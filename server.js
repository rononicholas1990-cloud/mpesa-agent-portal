
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const ZETUPAY_BASE_URL = "https://pay.zetupay.co.ke/api/v1";
const ZETUPAY_SECRET_KEY = process.env.ZETUPAY_SECRET_KEY;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    process.env.NODE_ENV === "production"
      ? { rejectUnauthorized: false }
      : false,
  connectionTimeoutMillis: 10000,
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.use(
  "/api/",
  rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: "draft-7",
    legacyHeaders: false,
  })
);

function normalizePhone(phone) {
  let value = String(phone || "").replace(/\D/g, "");

  if (value.startsWith("0")) value = "254" + value.slice(1);
  if (value.startsWith("7") || value.startsWith("1")) {
    value = "254" + value;
  }

  if (!/^254[17]\d{8}$/.test(value)) {
    throw new Error("Enter a valid Kenyan mobile number.");
  }

  return value;
}

function safeEqual(a, b) {
  const first = Buffer.from(String(a || ""));
  const second = Buffer.from(String(b || ""));

  return (
    first.length === second.length &&
    crypto.timingSafeEqual(first, second)
  );
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id BIGSERIAL PRIMARY KEY,
      reference VARCHAR(40) UNIQUE NOT NULL,
      type VARCHAR(30) NOT NULL,
      customer_phone VARCHAR(20) NOT NULL,
      agent_number VARCHAR(30) NOT NULL,
      store_number VARCHAR(30) NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      zetupay_reference VARCHAR(100),
      agent_confirmation VARCHAR(100),
      payment_key VARCHAR(150),
      wave_transaction_id VARCHAR(150),
      receipt_number VARCHAR(100),
      payment_phone VARCHAR(20),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS transaction_phone_idx
      ON transactions(customer_phone);

    CREATE INDEX IF NOT EXISTS transaction_agent_idx
      ON transactions(agent_number);

    CREATE TABLE IF NOT EXISTS webhook_events (
      id BIGSERIAL PRIMARY KEY,
      event_key VARCHAR(150) UNIQUE NOT NULL,
      payload JSONB NOT NULL,
      received_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  console.log("Database initialized.");
}

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      status: "online",
      database: "connected",
      service: "M-Pesa Agent Portal",
    });
  } catch (error) {
    console.error("Health check failed:", error.message);
    res.status(503).json({
      status: "degraded",
      database: "disconnected",
    });
  }
});

// Create deposit or withdrawal request
app.post("/api/transactions", async (req, res) => {
  const client = await pool.connect();

  try {
    const {
      type,
      customerPhone,
      agentNumber,
      storeNumber,
      amount,
    } = req.body;

    if (!["deposit", "cash_withdrawal_request"].includes(type)) {
      return res.status(400).json({
        error: "Invalid transaction type.",
      });
    }

    const phone = normalizePhone(customerPhone);
    const agent = String(agentNumber || "").trim();
    const store = String(storeNumber || "").trim();
    const value = Number(amount);

    if (!agent || !store) {
      return res.status(400).json({
        error: "Agent number and store number are required.",
      });
    }

    if (
      !Number.isInteger(value) ||
      value < 10 ||
      value > 250000
    ) {
      return res.status(400).json({
        error: "Amount must be between KSh 10 and KSh 250,000.",
      });
    }

    if (type === "deposit" && !ZETUPAY_SECRET_KEY) {
      return res.status(500).json({
        error: "ZetuPay secret key is not configured.",
      });
    }

    const reference =
      "AGT" +
      Date.now().toString(36).toUpperCase() +
      crypto.randomBytes(3).toString("hex").toUpperCase();

    await client.query("BEGIN");

    await client.query(
      `INSERT INTO transactions
       (reference, type, customer_phone, agent_number,
        store_number, amount, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        reference,
        type,
        phone,
        agent,
        store,
        value,
        type === "deposit" ? "pending" : "awaiting_agent",
      ]
    );

    await client.query("COMMIT");

    // Withdrawal requests are recorded only.
    // Actual M-Pesa payout requires a separately approved
    // and configured payout integration.
    if (type === "cash_withdrawal_request") {
      return res.status(202).json({
        success: true,
        reference,
        status: "awaiting_agent",
        message: "Withdrawal request recorded for agent processing.",
      });
    }

    // Deposit: initiate ZetuPay STK Push.
    const response = await fetch(
      `${ZETUPAY_BASE_URL}/payment/stk-push`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ZETUPAY_SECRET_KEY}`,
          "Content-Type": "application/json",
          "Idempotency-Key": reference,
        },
        body: JSON.stringify({
          amount: value,
          phoneNumber: phone,
          reference,
          identifier: `${agent}/${store}`,
          // channelId intentionally omitted:
          // use the wallet's default M-Pesa collection setup.
        }),
      }
    );

    const result = await response.json();

    if (!response.ok || !result.success) {
      await pool.query(
        `UPDATE transactions
         SET status = 'payment_failed', updated_at = NOW()
         WHERE reference = $1`,
        [reference]
      );

      return res.status(502).json({
        success: false,
        reference,
        error: result.message || "ZetuPay payment request failed.",
      });
    }

    const payment = result.data || {};

    await pool.query(
      `UPDATE transactions
       SET status = $1,
           payment_key = $2,
           wave_transaction_id = $3,
           zetupay_reference = $4,
           updated_at = NOW()
       WHERE reference = $5`,
      [
        payment.status || "processing",
        payment.paymentKey || null,
        payment.waveTransactionId || null,
        payment.reference || reference,
        reference,
      ]
    );

    return res.status(202).json({
      success: true,
      reference,
      status: payment.status || "processing",
      message: "M-Pesa payment prompt initiated. Check the customer's phone.",
    });
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {}

    console.error("Transaction error:", error.message);

    return res.status(500).json({
      error: error.message || "Transaction could not be processed.",
    });
  } finally {
    client.release();
  }
});

// ZetuPay webhook
app.post("/api/zetupay/webhook", async (req, res) => {
  try {
    const suppliedSecret = req.headers["x-zetupay-secret"];

    if (
      !ZETUPAY_SECRET_KEY ||
      !safeEqual(suppliedSecret, ZETUPAY_SECRET_KEY)
    ) {
      return res.status(401).json({
        error: "Unauthorized webhook.",
      });
    }

    const { event, data } = req.body || {};

    if (event !== "payment.success" || !data) {
      return res.status(200).json({
        received: true,
        ignored: true,
      });
    }

    const reference = String(data.reference || "");
    const amount = Number(data.amount);
    const transactionId = String(data.waveTransactionId || "");

    if (!reference || !transactionId || !Number.isFinite(amount)) {
      return res.status(400).json({
        error: "Incomplete payment information.",
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const existing = await client.query(
        `SELECT * FROM transactions
         WHERE reference = $1
         FOR UPDATE`,
        [reference]
      );

      if (existing.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          error: "Transaction not found.",
        });
      }

      const transaction = existing.rows[0];

      if (transaction.type !== "deposit") {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Transaction is not a deposit.",
        });
      }

      if (Number(transaction.amount) !== amount) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Payment amount does not match.",
        });
      }

      const eventKey = transactionId;

      const inserted = await client.query(
        `INSERT INTO webhook_events (event_key, payload)
         VALUES ($1, $2)
         ON CONFLICT (event_key) DO NOTHING
         RETURNING id`,
        [eventKey, JSON.stringify(req.body)]
      );

      if (inserted.rowCount === 0) {
        await client.query("COMMIT");
        return res.status(200).json({
          received: true,
          duplicate: true,
        });
      }

      await client.query(
        `UPDATE transactions
         SET status = 'completed',
             receipt_number = $1,
             wave_transaction_id = $2,
             updated_at = NOW()
         WHERE reference = $3`,
        [
          data.receiptNumber || null,
          transactionId,
          reference,
        ]
      );

      await client.query("COMMIT");

      return res.status(200).json({
        received: true,
        status: "completed",
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Webhook error:", error.message);
    return res.status(500).json({
      error: "Webhook processing failed.",
    });
  }
});

// Check transaction status
app.get("/api/transactions/:reference", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT reference, type, customer_phone,
              agent_number, store_number, amount,
              status, receipt_number, created_at, updated_at
       FROM transactions
       WHERE reference = $1`,
      [req.params.reference]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        error: "Transaction not found.",
      });
    }

    return res.json(result.rows[0]);
  } catch (error) {
    console.error("Status lookup error:", error.message);
    return res.status(500).json({
      error: "Could not retrieve transaction status.",
    });
  }
});

app.use((req, res) => {
  res.status(404).json({
    error: "Endpoint not found.",
  });
});

async function startServer() {
  try {
    await initializeDatabase();

    app.listen(PORT, () => {
      console.log(`M-Pesa Agent Portal running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Database initialization failed:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", async () => {
  console.log("Shutting down...");
  await pool.end();
  process.exit(0);
});

startServer();
