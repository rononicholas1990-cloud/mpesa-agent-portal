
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
app.use(express.json({ limit: "100kb" }));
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

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "M-Pesa Agent Portal"
  });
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
      (reference,type,customer_phone,agent_number,
       store_number,amount,status)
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
        ? "Deposit request recorded. Live ZetuPay collection must be configured."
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
      `SELECT reference,type,customer_phone,
      agent_number,store_number,amount,status,created_at
      FROM transactions WHERE reference=$1`,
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
    res.status(500).json({
      error: "Unable to check transaction"
    });
  }
});

const port = process.env.PORT || 3000;

app.listen(port, () => {
  console.log(`M-Pesa Portal running on port ${port}`);
});
