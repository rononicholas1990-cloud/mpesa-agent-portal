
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

const ZETUPAY_API =
  "https://pay.zetupay.co.ke/api/v1";

const clean = value => String(value ?? "").trim();

function generateReference() {
  return "VMP" +
    Date.now().toString(36).toUpperCase() +
    crypto.randomBytes(3).toString("hex").toUpperCase();
}

function normalizePhone(value) {
  const phone = clean(value).replace(/[+\s-]/g, "");

  if (/^0[17]\d{8}$/.test(phone)) {
    return "254" + phone.slice(1);
  }

  if (/^254[17]\d{8}$/.test(phone)) {
    return phone;
  }

  return null;
}

function secureCompare(a, b) {
  const first = Buffer.from(String(a || ""));
  const second = Buffer.from(String(b || ""));

  return first.length === second.length &&
    crypto.timingSafeEqual(first, second);
}

// DATABASE SETUP

async function initializeDatabase() {
  await pool.query(`
    ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS payment_key TEXT,
    ADD COLUMN IF NOT EXISTS wave_transaction_id TEXT,
    ADD COLUMN IF NOT EXISTS receipt_number TEXT,
    ADD COLUMN IF NOT EXISTS payment_phone TEXT
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS zetupay_webhook_events (
      wave_transaction_id TEXT PRIMARY KEY,
      reference TEXT NOT NULL,
      amount NUMERIC NOT NULL,
      received_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

// SECURITY AND MIDDLEWARE

app.use(helmet({
  contentSecurityPolicy: false
}));

app.use(express.json({
  limit: "100kb"
}));

app.use(express.static(
  path.join(__dirname, "public")
));

app.use("/api", rateLimit({
  windowMs: 60000,
  limit: 40
}));

// HEALTH CHECK

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "M-Pesa Agent Portal"
  });
});

// CREATE DEPOSIT AND INITIATE REAL STK PUSH

app.post("/api/transactions", async (req, res) => {
  const client = await pool.connect();

  try {
    const type = clean(req.body.type);
    const phone = normalizePhone(req.body.phone);
    const agent = clean(req.body.agentNumber);
    const store = clean(req.body.storeNumber);
    const amount = Number(req.body.amount);

    if (!["deposit", "cash_withdrawal_request"].includes(type)) {
      return res.status(400).json({
        error: "Invalid transaction type"
      });
    }

    if (!phone) {
      return res.status(400).json({
        error: "Enter a valid Kenyan phone number"
      });
    }

    if (!agent || !store) {
      return res.status(400).json({
        error: "Agent and store numbers are required"
      });
    }

    if (
      !Number.isInteger(amount) ||
      amount < 10 ||
      amount > 150000
    ) {
      return res.status(400).json({
        error: "Amount must be between KES 10 and KES 150,000"
      });
    }

    const reference = generateReference();

    const initialStatus = type === "deposit"
      ? "awaiting_payment"
      : "awaiting_agent";

    await client.query("BEGIN");

    const result = await client.query(
      `INSERT INTO transactions
       (reference, type, customer_phone, agent_number,
        store_number, amount, status, payment_phone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        reference,
        type,
        phone,
        agent,
        store,
        amount,
        initialStatus,
        phone
      ]
    );

    await client.query("COMMIT");

    const transaction = result.rows[0];

    // Withdrawal requests are recorded for agent processing.
    if (type === "cash_withdrawal_request") {
      return res.status(201).json({
        success: true,
        transaction,
        message: "Withdrawal request submitted. Await agent authorization."
      });
    }

    // Start ZetuPay STK Push on the server.
    const secret = process.env.ZETUPAY_SECRET_KEY;

    if (!secret || !secret.startsWith("sk_live_")) {
      return res.status(503).json({
        success: false,
        reference,
        error: "Production ZetuPay Secret Key is not configured"
      });
    }

    const response = await fetch(
      `${ZETUPAY_API}/payment/stk-push`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${secret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": reference
        },
        body: JSON.stringify({
          amount,
          phoneNumber: phone,
          reference,
          identifier: `agent:${agent}|store:${store}`
        })
      }
    );

    const resultData = await response.json();

    if (!response.ok || !resultData.success) {
      console.error(
        "ZetuPay STK error:",
        response.status,
        resultData
      );

      return res.status(502).json({
        success: false,
        reference,
        error: resultData.message ||
          resultData.error ||
          "Unable to initiate M-Pesa payment"
      });
    }

    const payment = resultData.data;

    await pool.query(
      `UPDATE transactions
       SET payment_key = $1,
           wave_transaction_id = $2,
           status = 'payment_processing'
       WHERE reference = $3`,
      [
        payment.paymentKey,
        payment.waveTransactionId,
        reference
      ]
    );

    return res.status(201).json({
      success: true,
      reference,
      paymentStatus: payment.status,
      transaction: {
        reference,
        type,
        phone,
        agentNumber: agent,
        storeNumber: store,
        amount,
        status: "payment_processing"
      },
      message: "M-Pesa prompt sent. Check your phone and enter your PIN to authorize payment."
    });

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    console.error("Transaction error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Transaction could not be processed"
    });

  } finally {
    client.release();
  }
});

// ZETUPAY PAYMENT CALLBACK

app.post("/api/zetupay/webhook", async (req, res) => {
  const secret = process.env.ZETUPAY_SECRET_KEY;
  const suppliedSecret = req.get("x-zetupay-secret");

  if (!secret || !secureCompare(suppliedSecret, secret)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized webhook"
    });
  }

  const { event, data } = req.body || {};

  if (event !== "payment.success") {
    return res.status(200).json({
      success: true,
      message: "Event received"
    });
  }

  if (!data || data.status !== "success") {
    return res.status(400).json({
      success: false,
      error: "Invalid payment event"
    });
  }

  const reference = clean(data.reference);
  const transactionId = clean(data.waveTransactionId);
  const amount = Number(data.amount);
  const receipt = clean(data.receiptNumber);

  if (
    !reference ||
    !transactionId ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    return res.status(400).json({
      success: false,
      error: "Incomplete payment information"
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const transaction = await client.query(
      `SELECT * FROM transactions
       WHERE reference = $1
       AND type = 'deposit'
       FOR UPDATE`,
      [reference]
    );

    if (!transaction.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        error: "Deposit reference not found"
      });
    }

    const current = transaction.rows[0];

    if (Number(current.amount) !== amount) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        error: "Payment amount does not match deposit"
      });
    }

    if (current.status === "completed") {
      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        message: "Deposit already completed"
      });
    }

    const inserted = await client.query(
      `INSERT INTO zetupay_webhook_events
       (wave_transaction_id, reference, amount)
       VALUES ($1,$2,$3)
       ON CONFLICT (wave_transaction_id) DO NOTHING
       RETURNING wave_transaction_id`,
      [transactionId, reference, amount]
    );

    if (!inserted.rowCount) {
      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        message: "Duplicate callback received"
      });
    }

    await client.query(
      `UPDATE transactions
       SET status = 'completed',
           wave_transaction_id = $1,
           receipt_number = $2
       WHERE reference = $3`,
      [transactionId, receipt, reference]
    );

    await client.query("COMMIT");

    console.log("DEPOSIT CONFIRMED", {
      reference,
      amount,
      receipt,
      transactionId
    });

    return res.status(200).json({
      success: true,
      message: "Deposit confirmed",
      reference,
      amount,
      receiptNumber: receipt,
      status: "completed"
    });

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    console.error("Webhook error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Webhook processing failed"
    });

  } finally {
    client.release();
  }
});

// CHECK TRANSACTION

app.get("/api/transactions/:reference", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT reference, type, customer_phone,
       agent_number, store_number, amount, status,
       receipt_number, created_at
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

// START SERVER AFTER DATABASE INITIALIZATION

const port = process.env.PORT || 3000;

initializeDatabase()
  .then(() => {
    app.listen(port, () => {
      console.log(
        `M-Pesa Agent Portal running on port ${port}`
      );
    });
  })
  .catch(error => {
    console.error("Database initialization failed:", error);
    process.exit(1);
  });
