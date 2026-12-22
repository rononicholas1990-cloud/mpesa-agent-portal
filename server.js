
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: false }
    : false
});

app.use(helmet({ contentSecurityPolicy: false }));

// Preserve the exact raw JSON body for ZetuPay signature verification.
app.use(express.json({
  limit: "100kb",
  verify: (req, res, buffer) => {
    req.rawBody = Buffer.from(buffer);
  }
}));

app.use(express.static(path.join(__dirname, "public")));

app.use("/api", rateLimit({
  windowMs: 60000,
  limit: 40
}));

const clean = value => String(value ?? "").trim();

function generateReference() {
  return "VMP" +
    Date.now().toString(36).toUpperCase() +
    crypto.randomBytes(3).toString("hex").toUpperCase();
}

function validPhone(phone) {
  return /^(?:2547|2541|07|01)\d{8}$/.test(phone);
}

// VERIFY ZETUPAY WEBHOOK SIGNATURE

function verifyZetuPaySignature(req) {
  const secret = process.env.ZETUPAY_SECRET_KEY;
  const header = req.get("x-zetupay-signature") || "";

  if (!secret || !req.rawBody) return false;

  const parts = {};

  for (const item of header.split(",")) {
    const index = item.indexOf("=");

    if (index === -1) continue;

    const key = item.slice(0, index).trim();
    const value = item.slice(index + 1).trim();

    parts[key] = value;
  }

  const timestamp = Number(parts.t);
  const signature = parts.v1 || "";

  if (
    !Number.isInteger(timestamp) ||
    !/^[a-f0-9]{64}$/i.test(signature)
  ) {
    return false;
  }

  const currentTime = Math.floor(Date.now() / 1000);

  if (Math.abs(currentTime - timestamp) > 300) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${parts.t}.${req.rawBody.toString("utf8")}`)
    .digest("hex");

  const receivedBuffer = Buffer.from(signature, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");

  return (
    receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

// HEALTH CHECK

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "M-Pesa Agent Portal"
  });
});

// ZETUPAY TRANSACTION CALLBACK
// URL:
// https://mpesa-agent-portal.onrender.com/api/zetupay/webhook

app.post("/api/zetupay/webhook", async (req, res) => {
  if (!verifyZetuPaySignature(req)) {
    return res.status(401).json({
      success: false,
      error: "Invalid ZetuPay webhook signature"
    });
  }

  const payment = req.body;

  if (payment.status !== "success") {
    return res.status(200).json({
      success: true,
      message: "No successful payment to process"
    });
  }

  const reference = clean(payment.reference);
  const waveTransactionId = clean(payment.waveTransactionId);
  const amount = Number(payment.amount);

  if (
    !reference ||
    !waveTransactionId ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid payment information"
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Store unique ZetuPay transaction IDs to prevent duplicate processing.
    await client.query(`
      CREATE TABLE IF NOT EXISTS zetupay_webhook_events (
        wave_transaction_id TEXT PRIMARY KEY,
        reference TEXT NOT NULL,
        amount NUMERIC NOT NULL,
        received_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    const event = await client.query(
      `INSERT INTO zetupay_webhook_events
       (wave_transaction_id, reference, amount)
       VALUES ($1, $2, $3)
       ON CONFLICT (wave_transaction_id) DO NOTHING
       RETURNING wave_transaction_id`,
      [waveTransactionId, reference, amount]
    );

    // ZetuPay may retry the same callback.
    if (event.rowCount === 0) {
      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        message: "Duplicate callback already processed"
      });
    }

    // Only complete a matching, unpaid deposit.
    const updated = await client.query(
      `UPDATE transactions
       SET status = 'completed'
       WHERE reference = $1
         AND type = 'deposit'
         AND amount = $2
         AND status = 'awaiting_payment'
       RETURNING reference, amount, status`,
      [reference, amount]
    );

    if (updated.rowCount === 0) {
      // Check whether this reference was already completed.
      const existing = await client.query(
        `SELECT reference, amount, status
         FROM transactions
         WHERE reference = $1
           AND type = 'deposit'`,
        [reference]
      );

      if (
        existing.rowCount &&
        existing.rows[0].status === "completed" &&
        Number(existing.rows[0].amount) === amount
      ) {
        await client.query("COMMIT");

        return res.status(200).json({
          success: true,
          message: "Deposit was already completed"
        });
      }

      throw new Error(
        "No matching awaiting deposit found for this payment"
      );
    }

    await client.query("COMMIT");

    console.log("ZetuPay deposit confirmed:", {
      reference,
      waveTransactionId,
      amount,
      receiptNumber: payment.receiptNumber
    });

    return res.status(200).json({
      success: true,
      message: "Deposit successfully confirmed",
      reference,
      amount,
      status: "completed"
    });

  } catch (error) {
    await client.query("ROLLBACK");

    console.error("ZetuPay webhook error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Webhook processing failed"
    });

  } finally {
    client.release();
  }
});

// CREATE DEPOSIT OR WITHDRAWAL REQUEST

app.post("/api/transactions", async (req, res) => {
  try {
    const type = clean(req.body.type);
    const phone = clean(req.body.phone).replace(/[+\s-]/g, "");
    const agent = clean(req.body.agentNumber);
    const store = clean(req.body.storeNumber);
    const amount = Number(req.body.amount);

    if (!["deposit", "cash_withdrawal_request"].includes(type)) {
      return res.status(400).json({
        error: "Invalid transaction type"
      });
    }

    if (!validPhone(phone)) {
      return res.status(400).json({
        error: "Invalid Kenyan phone number"
      });
    }

    if (!agent || !store) {
      return res.status(400).json({
        error: "Agent and store numbers are required"
      });
    }

    if (!Number.isFinite(amount) || amount < 10 || amount > 150000) {
      return res.status(400).json({
        error: "Invalid transaction amount"
      });
    }

    const reference = generateReference();

    const status = type === "deposit"
      ? "awaiting_payment"
      : "awaiting_agent";

    const result = await pool.query(
      `INSERT INTO transactions
       (reference, type, customer_phone, agent_number,
        store_number, amount, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      [
        reference,
        type,
        phone,
        agent,
        store,
        amount,
        status
      ]
    );

    res.status(201).json({
      success: true,
      transaction: result.rows[0],
      message: type === "deposit"
        ? "Deposit request recorded. ZetuPay payment initiation must be configured."
        : "Withdrawal request recorded. Agent authorization is required."
    });

  } catch (error) {
    console.error(error.message);

    res.status(500).json({
      error: "Transaction could not be created"
    });
  }
});

// CHECK TRANSACTION

app.get("/api/transactions/:reference", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT reference, type, customer_phone,
       agent_number, store_number, amount, status, created_at
       FROM transactions
       WHERE reference = $1`,
      [clean(req.params.reference)]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: "Transaction not found"
      });
    }

    res.json({
      transaction: result.rows[0]
    });

  } catch (error) {
    console.error(error.message);

    res.status(500).json({
      error: "Unable to check transaction"
    });
  }
});

const port = process.env.PORT || 3000;

app.listen(port, () => {
  console.log(`M-Pesa Portal running on port ${port}`);
});
