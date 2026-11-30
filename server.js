require("dotenv").config();
const http = require("http");
const BOT_TOKEN = process.env.BOT_TOKEN;

const START_TELEGRAM_BOT = process.env.START_TELEGRAM_BOT !== "false";
let telegramBot = null;
if (START_TELEGRAM_BOT && BOT_TOKEN) {
  telegramBot = require("./bot");
} else {
  console.log("Telegram Bot not started:", !BOT_TOKEN ? "BOT_TOKEN missing" : "disabled by environment");
}

const WALLEX_API_KEY = process.env.WALLEX_API_KEY;
const REAL_TRADE_ENABLED = process.env.REAL_TRADE_ENABLED === "true";
console.log("TRON ENV RUNTIME STATUS:", {
  TRON_FULLNODE: Boolean(String(process.env.TRON_FULLNODE || "https://api.trongrid.io").trim()),
  TRON_USDT_CONTRACT: Boolean(String(process.env.TRON_USDT_CONTRACT || "").trim()),
  TRON_TREASURY_ADDRESS: Boolean(String(process.env.TRON_TREASURY_ADDRESS || "").trim())
});

const crypto = require("crypto");
const { Pool } = require("pg");
const { TronWeb } = require("tronweb");


function validateTelegramInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;

  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");

    if (!hash) return null;

    params.delete("hash");

    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");

    const secretKey = crypto
      .createHmac("sha256", "WebAppData")
      .update(BOT_TOKEN)
      .digest();

    const calculatedHash = crypto
      .createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    if (calculatedHash !== hash) return null;

    const authDate = Number(params.get("auth_date"));
    const now = Math.floor(Date.now() / 1000);
    const maxAge = 24 * 60 * 60;

    if (!Number.isFinite(authDate) || authDate <= 0 || now - authDate > maxAge || authDate - now > 60) {
      return null;
    }

    const user = params.get("user");
    if (!user) return null;

    const telegramUser = JSON.parse(user);
    console.log("TELEGRAM AUTH OK ID:", telegramUser.id);
    return telegramUser;

  } catch (error) {
    console.log("TELEGRAM AUTH ERROR:", error.message);
    return null;
  }
}


function getTelegramUserFromRequest(req) {
  const initData = req.headers["x-telegram-init-data"];

  if (!initData) return null;

  return validateTelegramInitData(initData);
}

function isAdminTelegramUser(telegramUser) {
  const adminId = String(process.env.ADMIN_TELEGRAM_ID || "").trim();

  if (!adminId || !telegramUser || !telegramUser.id) {
    return false;
  }

  return String(telegramUser.id) === adminId;
}


async function isAdminAutoTradeUser(userId) {
  const adminId = String(process.env.ADMIN_TELEGRAM_ID || "").trim();
  if (!adminId) return false;

  const result = await pool.query(
    "SELECT 1 FROM users WHERE id = $1 AND telegram_id = $2 LIMIT 1",
    [userId, adminId]
  );

  return result.rows.length === 1;
}


async function getOrCreateTelegramWallet(telegramUser) {
  if (!telegramUser || !telegramUser.id) {
    return null;
  }

  const telegramId = String(telegramUser.id);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const userResult = await client.query(`
      INSERT INTO users (telegram_id)
      VALUES ($1)
      ON CONFLICT (telegram_id)
      DO UPDATE SET telegram_id = EXCLUDED.telegram_id
      RETURNING id, telegram_id
    `, [telegramId]);

    const user = userResult.rows[0];

    const walletResult = await client.query(`
      INSERT INTO wallets (user_id, balance, locked_balance, currency)
      VALUES ($1, 0, 0, 'USDT')
      ON CONFLICT (user_id)
      DO UPDATE SET user_id = EXCLUDED.user_id
      RETURNING
        id,
        user_id,
        balance,
        locked_balance,
        currency,
        tron_address,
        tron_network,
        tron_address_status,
        deposit_enabled,
        deposit_tron_address,
        deposit_tron_network
    `, [user.id]);

    await client.query("COMMIT");

    return {
      user,
      wallet: walletResult.rows[0]
    };

  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

// Prevent an idle PostgreSQL connection error from crashing Node.js.
pool.on("error", (error) => {
  console.log(
    "POSTGRES POOL ERROR:",
    error.message
  );
});
async function testDatabase() {
  try {
    const result = await pool.query("SELECT NOW()");
    console.log("DATABASE OK:", result.rows[0]);
  } catch (error) {
    console.log("DATABASE ERROR:", error.message);
  }
}
// testDatabase(); removed; initDatabase handles DB startup

async function initDatabase() {
  try {
    await pool.query(`

      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        telegram_id BIGINT UNIQUE NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS tronlink_auth_challenges (
        action_id UUID PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose VARCHAR(10) NOT NULL CHECK (purpose IN ('LOGIN', 'SIGN')),
        expected_address TEXT,
        challenge_message TEXT,
        verified_address TEXT,
        status VARCHAR(15) NOT NULL DEFAULT 'PENDING',
        callback_code INTEGER,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMP NOT NULL,
        consumed_at TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_tronlink_challenges_user
      ON tronlink_auth_challenges(user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS wallets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        balance NUMERIC(20,8) NOT NULL DEFAULT 0,
        locked_balance NUMERIC(20,8) NOT NULL DEFAULT 0,
        currency VARCHAR(10) NOT NULL DEFAULT 'USDT',
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id)
      );

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS tron_address TEXT;

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS tron_address_status VARCHAR(20) NOT NULL DEFAULT 'PENDING';

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS tron_address_updated_at TIMESTAMP;

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS tron_address_approved_at TIMESTAMP;

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS tron_address_approved_by BIGINT;

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS auto_trade_enabled BOOLEAN DEFAULT FALSE;

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS trading_mode VARCHAR(10) NOT NULL DEFAULT 'LOW';


      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS tron_network VARCHAR(20) DEFAULT 'TRC20';

      ALTER TABLE wallets
      ADD COLUMN IF NOT EXISTS deposit_enabled BOOLEAN DEFAULT FALSE;

      CREATE TABLE IF NOT EXISTS wallet_transactions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        type VARCHAR(20) NOT NULL,
        amount NUMERIC(20,8) NOT NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'USDT',
        status VARCHAR(20) NOT NULL,
        description TEXT,
        destination_address TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );

      ALTER TABLE wallet_transactions
      ADD COLUMN IF NOT EXISTS destination_address TEXT;

      CREATE TABLE IF NOT EXISTS trades (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        symbol VARCHAR(20) NOT NULL DEFAULT 'BTC/USDT',
        side VARCHAR(10) NOT NULL,
        price NUMERIC(20,8) NOT NULL,
        quantity NUMERIC(20,8) NOT NULL,
        amount NUMERIC(20,8) NOT NULL,
        profit NUMERIC(20,8) DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
        created_at TIMESTAMP DEFAULT NOW(),
        closed_at TIMESTAMP,
        wallex_order_id TEXT,
        wallex_order_status VARCHAR(50),
        reconciliation_status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
      );

      ALTER TABLE trades
      ADD COLUMN IF NOT EXISTS wallex_order_id TEXT;

      ALTER TABLE trades
      ADD COLUMN IF NOT EXISTS wallex_order_status VARCHAR(50);

      ALTER TABLE trades
      ADD COLUMN IF NOT EXISTS reconciliation_status VARCHAR(30) NOT NULL DEFAULT 'PENDING';

      CREATE TABLE IF NOT EXISTS auto_trade_orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES users(id),
        trade_id INTEGER REFERENCES trades(id),
        side VARCHAR(10) NOT NULL CHECK (side IN ('BUY', 'SELL')),
        symbol VARCHAR(20) NOT NULL DEFAULT 'BTC/USDT',
        idempotency_key TEXT NOT NULL UNIQUE,
        requested_amount NUMERIC(20,8) NOT NULL,
        reserved_amount NUMERIC(20,8) NOT NULL DEFAULT 0,
        executed_qty NUMERIC(20,8) NOT NULL DEFAULT 0,
        executed_price NUMERIC(20,8),
        executed_sum NUMERIC(20,8) NOT NULL DEFAULT 0,
        wallex_order_id TEXT UNIQUE,
        wallex_status VARCHAR(50),
        status VARCHAR(30) NOT NULL DEFAULT 'RESERVED',
        realized_profit NUMERIC(20,8) NOT NULL DEFAULT 0,
        request_data JSONB,
        response_data JSONB,
        error_message TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        submitted_at TIMESTAMP,
        completed_at TIMESTAMP
      );

      INSERT INTO users (telegram_id)
      VALUES (999999999)
      ON CONFLICT (telegram_id) DO NOTHING;

      INSERT INTO wallets (user_id, balance, locked_balance, currency)
      SELECT id, 0, 0, 'USDT'
      FROM users
      WHERE telegram_id = 999999999
      ON CONFLICT (user_id) DO NOTHING;
    `);

    console.log("DATABASE TABLES OK");
  } catch (error) {
    console.log("DATABASE INIT ERROR:", error);
    throw error;
  }
}

const databaseReady = initDatabase();
// =========================
// Read JSON Request Body
// =========================
function readJsonBody(req) {
  return new Promise((resolve, reject) => {

    let body = "";

    req.on("data", chunk => {
      body += chunk;

      if (body.length > 10000) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (!body) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(new Error("Invalid JSON body"));
      }
    });

    req.on("error", reject);
  });
}

// =========================
// Verify TRON USDT TRC20 Transaction
// =========================
async function verifyTronUsdtTransaction({
  blockchainTxid,
  destinationAddress,
  amount
}) {
  const txid = String(blockchainTxid || "").trim();
  const destination = String(destinationAddress || "").trim();
  const withdrawalAmount = Number(amount);

  if (!/^[a-fA-F0-9]{64}$/.test(txid)) {
    return {
      verified: false,
      final: true,
      reason: "Invalid TRON transaction ID"
    };
  }

  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(destination)) {
    return {
      verified: false,
      final: true,
      reason: "Invalid destination address"
    };
  }

  if (!Number.isFinite(withdrawalAmount) || withdrawalAmount <= 0) {
    return {
      verified: false,
      final: true,
      reason: "Invalid withdrawal amount"
    };
  }

  const fullnode =
    String(process.env.TRON_FULLNODE || "").replace(/\/+$/, "");

  const usdtContract =
    String(process.env.TRON_USDT_CONTRACT || "").trim();

  const treasuryAddress =
    String(process.env.TRON_TREASURY_ADDRESS || "").trim();

  if (!fullnode || !usdtContract || !treasuryAddress) {
    throw new Error(
      "TRON verification configuration is incomplete"
    );
  }

  // =========================
  // 1. Get transaction
  // =========================
  const txResponse = await fetch(
    `${fullnode}/wallet/gettransactionbyid?value=${encodeURIComponent(txid)}`
  );

  if (!txResponse.ok) {
    throw new Error(
      `TRON transaction HTTP ${txResponse.status}`
    );
  }

  const txData = await txResponse.json();

  if (!txData || !txData.txID) {
    return {
      verified: false,
      final: false,
      reason: "TRON transaction not found"
    };
  }

  // =========================
  // 2. Validate transaction type
  // =========================
  const contract =
    txData?.raw_data?.contract?.[0];

  if (!contract || contract.type !== "TriggerSmartContract") {
    return {
      verified: false,
      final: true,
      reason: "Transaction is not a TRC20 contract transaction"
    };
  }

  const parameter =
    contract?.parameter?.value;

  if (!parameter) {
    return {
      verified: false,
      final: true,
      reason: "TRC20 transaction parameters missing"
    };
  }

  // =========================
  // 3. Normalize TRON address
  // =========================
  function normalizeTronHexAddress(value) {
    const hex = String(value || "").trim();

    if (!hex) {
      return "";
    }

    const normalized =
      hex.startsWith("41")
        ? hex
        : `41${hex}`;

    try {
      return TronWeb.address.fromHex(normalized);
    } catch (error) {
      return "";
    }
  }

  const senderAddress =
    normalizeTronHexAddress(
      parameter.owner_address
    );

  const contractAddress =
    normalizeTronHexAddress(
      parameter.contract_address
    );

  if (senderAddress !== treasuryAddress) {
    return {
      verified: false,
      final: true,
      reason: "Transaction sender is not treasury"
    };
  }

  if (contractAddress !== usdtContract) {
    return {
      verified: false,
      final: true,
      reason: "Transaction contract is not configured USDT"
    };
  }

  // =========================
  // 4. Get solidified receipt
  // =========================
  const receiptResponse = await fetch(
    `${fullnode}/walletsolidity/gettransactioninfobyid?value=${encodeURIComponent(txid)}`
  );

  if (!receiptResponse.ok) {
    throw new Error(
      `TRON receipt HTTP ${receiptResponse.status}`
    );
  }

  const receipt = await receiptResponse.json();

  if (!receipt || !receipt.id) {
    return {
      verified: false,
      final: false,
      reason: "Transaction is not solidified yet"
    };
  }

  if (receipt?.receipt?.result !== "SUCCESS") {
    return {
      verified: false,
      final: receipt?.receipt?.result ? true : false,
      reason: receipt?.receipt?.result
        ? "TRON transaction failed"
        : "TRON receipt result not available"
    };
  }

  // =========================
  // 5. Find USDT Transfer event
  // =========================
  const logs =
    Array.isArray(receipt.log)
      ? receipt.log
      : [];

  const transferTopic =
    "ddf252ad1be2c89b69c2b068fc378daa951ba7f163c4a11628f55a4df523b3ef";

  const amountString = String(amount).trim();

  if (!/^\d+(?:\.\d{1,6})?$/.test(amountString)) {
    return {
      verified: false,
      final: true,
      reason: "Withdrawal amount must have at most 6 decimal places"
    };
  }

  const [wholePart, decimalPart = ""] =
    amountString.split(".");

  const expectedRawAmount =
    BigInt(wholePart) * 1_000_000n +
    BigInt((decimalPart + "000000").slice(0, 6));

  const expectedContract =
    String(usdtContract).toLowerCase();

  for (const log of logs) {
    const logAddress =
      normalizeTronHexAddress(
        log.address
      );

    if (
      String(logAddress).toLowerCase() !==
      expectedContract
    ) {
      continue;
    }

    const topics =
      Array.isArray(log.topics)
        ? log.topics
        : [];

    if (
      String(topics[0] || "").toLowerCase() !==
      transferTopic
    ) {
      continue;
    }

    if (
      !topics[1] ||
      !topics[2] ||
      !log.data
    ) {
      continue;
    }

    const fromAddress =
      normalizeTronHexAddress(
        String(topics[1]).slice(-40)
      );

    const toAddress =
      normalizeTronHexAddress(
        String(topics[2]).slice(-40)
      );

    let rawValue;

    try {
      rawValue =
        BigInt(`0x${String(log.data)}`);
    } catch (error) {
      continue;
    }

    if (
      fromAddress === treasuryAddress &&
      toAddress === destination &&
      rawValue === expectedRawAmount
    ) {
      return {
        verified: true,
        final: true,
        reason: "Verified TRC20 USDT transfer",
        txid,
        amount: amountString,
        destination: toAddress
      };
    }
  }

  return {
    verified: false,
    final: true,
    reason: "Matching USDT Transfer event not found"
  };
}


// =========================
// Verify TRON USDT TRC20 Deposit
// =========================
async function verifyTronUsdtDeposit({
  blockchainTxid,
  destinationAddress
}) {
  const txid = String(blockchainTxid || "").trim();
  const destination = String(destinationAddress || "").trim();

  if (!/^[a-fA-F0-9]{64}$/.test(txid)) {
    return {
      verified: false,
      final: true,
      reason: "Invalid TRON transaction ID"
    };
  }

  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(destination)) {
    return {
      verified: false,
      final: true,
      reason: "Invalid deposit address"
    };
  }

  const fullnode =
    String(process.env.TRON_FULLNODE || "").replace(/\/+$/, "");

  const usdtContract =
    String(process.env.TRON_USDT_CONTRACT || "").trim();

  if (!fullnode || !usdtContract) {
    throw new Error(
      "TRON deposit verification configuration is incomplete"
    );
  }

  const txResponse = await fetch(
    `${fullnode}/wallet/gettransactionbyid?value=${encodeURIComponent(txid)}`
  );

  if (!txResponse.ok) {
    throw new Error(
      `TRON transaction HTTP ${txResponse.status}`
    );
  }

  const txData = await txResponse.json();

  if (!txData || txData.txID !== txid) {
    return {
      verified: false,
      final: false,
      reason: "TRON transaction not found"
    };
  }

  const contract =
    txData?.raw_data?.contract?.[0];

  if (
    !contract ||
    contract.type !== "TriggerSmartContract"
  ) {
    return {
      verified: false,
      final: true,
      reason: "Transaction is not a TRC20 contract transaction"
    };
  }

  const parameter =
    contract?.parameter?.value;

  if (!parameter) {
    return {
      verified: false,
      final: true,
      reason: "TRC20 transaction parameters missing"
    };
  }

  function normalizeDepositTronHexAddress(value) {
    const hex = String(value || "").trim();

    if (!hex) {
      return "";
    }

    const normalized =
      hex.startsWith("41")
        ? hex
        : `41${hex}`;

    try {
      return TronWeb.address.fromHex(normalized);
    } catch (error) {
      return "";
    }
  }

  const contractAddress =
    normalizeDepositTronHexAddress(
      parameter.contract_address
    );

  if (
    String(contractAddress).toLowerCase() !==
    String(usdtContract).toLowerCase()
  ) {
    return {
      verified: false,
      final: true,
      reason: "Transaction contract is not configured USDT"
    };
  }

  const receiptResponse = await fetch(
    `${fullnode}/walletsolidity/gettransactioninfobyid?value=${encodeURIComponent(txid)}`
  );

  if (!receiptResponse.ok) {
    throw new Error(
      `TRON receipt HTTP ${receiptResponse.status}`
    );
  }

  const receipt = await receiptResponse.json();

  if (!receipt || receipt.id !== txid) {
    return {
      verified: false,
      final: false,
      reason: "Transaction is not solidified yet"
    };
  }

  if (receipt?.receipt?.result !== "SUCCESS") {
    return {
      verified: false,
      final: true,
      reason: "TRON transaction failed"
    };
  }

  const logs =
    Array.isArray(receipt.log)
      ? receipt.log
      : [];

  const transferTopic =
    "ddf252ad1be2c89b69c2b068fc378daa951ba7f163c4a11628f55a4df523b3ef";

  for (const log of logs) {
    const logAddress =
      normalizeDepositTronHexAddress(
        log.address
      );

    if (
      String(logAddress).toLowerCase() !==
      String(usdtContract).toLowerCase()
    ) {
      continue;
    }

    const topics =
      Array.isArray(log.topics)
        ? log.topics
        : [];

    if (
      String(topics[0] || "").toLowerCase() !==
      transferTopic
    ) {
      continue;
    }

    if (
      !topics[1] ||
      !topics[2] ||
      !log.data
    ) {
      continue;
    }

    const fromAddress =
      normalizeDepositTronHexAddress(
        String(topics[1]).slice(-40)
      );

    const toAddress =
      normalizeDepositTronHexAddress(
        String(topics[2]).slice(-40)
      );

    if (toAddress !== destination) {
      continue;
    }

    if (String(log.data).length !== 64) {
      continue;
    }

    let rawValue;

    try {
      rawValue =
        BigInt(`0x${String(log.data)}`);
    } catch (error) {
      continue;
    }

    if (rawValue <= 0n) {
      continue;
    }

    const amount =
      Number(rawValue) / 1_000_000;

    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }

    return {
      verified: true,
      final: true,
      reason: "Verified TRC20 USDT deposit",
      txid,
      amountRaw: rawValue.toString(),
      amount: amount.toFixed(6),
      from: fromAddress,
      destination: toAddress
    };
  }

  return {
    verified: false,
    final: true,
    reason: "Matching USDT deposit Transfer event not found"
  };
}

const PORT = Number(process.env.PORT) || 3000;

let botStatus = "stopped";

// =========================
// Paper Trading
// =========================


// =========================
// TRC20 Fee / Energy Estimation
// =========================
async function estimateTrc20TransferFeeLimit({
  destinationAddress,
  rawAmount
}) {
  const fullNode =
    String(process.env.TRON_FULLNODE || "https://api.trongrid.io").trim();

  const contract =
    String(process.env.TRON_USDT_CONTRACT || "").trim();

  const owner =
    String(process.env.TRON_TREASURY_ADDRESS || "").trim();

  if (!fullNode || !contract || !owner) {
    throw new Error(
      "TRON fee estimation configuration is incomplete"
    );
  }

  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(destinationAddress)) {
    throw new Error("Invalid TRON destination address");
  }

  const amountString = String(rawAmount || "").trim();

  if (!/^\d+$/.test(amountString) || BigInt(amountString) <= 0n) {
    throw new Error("Invalid TRC20 raw amount");
  }

  const tronWeb =
    new TronWeb({ fullHost: fullNode });

  const parameter =
    tronWeb.utils.abi
      .encodeParams(
        ["address", "uint256"],
        [destinationAddress, amountString]
      )
      .replace(/^0x/, "");

  const estimateResponse =
    await fetch(
      fullNode + "/wallet/triggerconstantcontract",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          owner_address: owner,
          contract_address: contract,
          function_selector:
            "transfer(address,uint256)",
          parameter,
          call_value: 0,
          visible: true
        })
      }
    );

  const estimate =
    await estimateResponse.json();

  if (!estimateResponse.ok) {
    throw new Error(
      "TRON energy estimation HTTP error"
    );
  }

  if (
    !estimate.result ||
    estimate.result.result !== true
  ) {
    throw new Error(
      estimate.result?.message ||
      "TRON energy estimation failed"
    );
  }

  const energyUsed =
    Number(estimate.energy_used);

  if (
    !Number.isFinite(energyUsed) ||
    energyUsed <= 0
  ) {
    throw new Error(
      "TRON energy estimate is invalid"
    );
  }

  const parametersResponse =
    await fetch(
      fullNode + "/wallet/getchainparameters"
    );

  const parameters =
    await parametersResponse.json();

  const chainParameters =
    Array.isArray(parameters.chainParameter)
      ? parameters.chainParameter
      : [];

  const energyFeeParameter =
    chainParameters.find(
      item => item.key === "getEnergyFee"
    );

  const maxFeeLimitParameter =
    chainParameters.find(
      item => item.key === "getMaxFeeLimit"
    );

  const energyFee =
    Number(energyFeeParameter?.value);

  const maxFeeLimit =
    Number(maxFeeLimitParameter?.value);

  if (
    !Number.isFinite(energyFee) ||
    energyFee <= 0 ||
    !Number.isFinite(maxFeeLimit) ||
    maxFeeLimit <= 0
  ) {
    throw new Error(
      "Invalid TRON fee parameters"
    );
  }

  // 30% safety buffer for dynamic Energy/state changes.
  const safetyMultiplier = 1.30;

  const estimatedFeeLimit =
    Math.ceil(
      energyUsed *
      energyFee *
      safetyMultiplier
    );

  const feeLimit =
    Math.min(
      estimatedFeeLimit,
      maxFeeLimit
    );

  if (feeLimit <= 0) {
    throw new Error(
      "Calculated fee limit is invalid"
    );
  }

  return {
    energyUsed,
    energyFee,
    maxFeeLimit,
    safetyMultiplier,
    feeLimit
  };
}

// =========================
// TRC20 Withdrawal Transaction Builder
// =========================
async function buildTrc20UsdtWithdrawalTransaction({
  destinationAddress,
  amount
}) {
  const fullNode =
    String(process.env.TRON_FULLNODE || "https://api.trongrid.io").trim();

  const contract =
    String(process.env.TRON_USDT_CONTRACT || "").trim();

  const owner =
    String(process.env.TRON_TREASURY_ADDRESS || "").trim();

  if (!fullNode || !contract || !owner) {
    throw new Error(
      "TRON withdrawal configuration is incomplete"
    );
  }

  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(destinationAddress)) {
    throw new Error(
      "Invalid TRON destination address"
    );
  }

  const amountString =
    String(amount || "").trim();

  if (!/^\d+(?:\.\d+)?$/.test(amountString)) {
    throw new Error(
      "Withdrawal amount must be a valid decimal number"
    );
  }

  const [wholePart, decimalPart = ""] =
    amountString.split(".");

  if (decimalPart.length > 6 && /[^0]/.test(decimalPart.slice(6))) {
    throw new Error(
      "Withdrawal amount must have at most 6 decimal places"
    );
  }

  const normalizedAmountString =
    wholePart + (decimalPart ? "." + decimalPart.slice(0, 6) : "");

  const [normalizedWholePart, normalizedDecimalPart = ""] =
    normalizedAmountString.split(".");

  const rawAmount =
    (
      BigInt(normalizedWholePart) * 1_000_000n +
      BigInt(
        (normalizedDecimalPart + "000000").slice(0, 6)
      )
    ).toString();

  if (BigInt(rawAmount) <= 0n) {
    throw new Error(
      "Withdrawal amount must be greater than zero"
    );
  }

  const feeInfo =
    await estimateTrc20TransferFeeLimit({
      destinationAddress,
      rawAmount
    });

  const tronWeb =
    new TronWeb({
      fullHost: fullNode
    });

  const transactionResult =
    await tronWeb.transactionBuilder.triggerSmartContract(
      contract,
      "transfer(address,uint256)",
      {
        feeLimit: feeInfo.feeLimit,
        callValue: 0
      },
      [
        {
          type: "address",
          value: destinationAddress
        },
        {
          type: "uint256",
          value: rawAmount
        }
      ],
      owner
    );

  if (
    !transactionResult ||
    transactionResult.result?.result !== true ||
    !transactionResult.transaction
  ) {
    throw new Error(
      "TRON withdrawal transaction construction failed"
    );
  }

  // Refresh TRON transaction timing so it does not expire
  // before the separate sign/broadcast steps are completed.
  const transaction = transactionResult.transaction;
  const now = Date.now();

  if (!transaction.raw_data) {
    throw new Error("TRON transaction raw_data is missing");
  }

  transaction.raw_data.timestamp = now;
  transaction.raw_data.expiration = now + (2 * 60 * 60 * 1000);

  const transactionPb =
    tronWeb.utils.transaction.txJsonToPb(transaction);

  const refreshedTxID =
    tronWeb.utils.transaction
      .txPbToTxID(transactionPb)
      .replace(/^0x/, "");

  const refreshedRawDataHex =
    tronWeb.utils.transaction.txPbToRawDataHex(transactionPb);

  transaction.txID = refreshedTxID;
  transaction.raw_data_hex = refreshedRawDataHex;

  return {
    transaction,
    txID: refreshedTxID,
    rawDataHex: refreshedRawDataHex,
    expiration: transaction.raw_data.expiration,
    feeLimit: feeInfo.feeLimit,
    energyUsed: feeInfo.energyUsed,
    energyFee: feeInfo.energyFee,
    maxFeeLimit: feeInfo.maxFeeLimit,
    rawAmount
  };
}

// =========================
// SECURE TRON SIGNER
// =========================
async function signTronTransaction(transaction) {
  const fullNode =
    String(process.env.TRON_FULLNODE || "https://api.trongrid.io").trim();

  const treasuryAddress =
    String(process.env.TRON_TREASURY_ADDRESS || "").trim();

  const privateKey =
    String(process.env.TRON_PRIVATE_KEY || "").trim();

  if (!treasuryAddress || !privateKey) {
    throw new Error(
      "TRON signer configuration is incomplete"
    );
  }

  const tronWeb =
    new TronWeb({
      fullHost: fullNode
    });

  const derivedAddress =
    tronWeb.address.fromPrivateKey(privateKey);

  if (!derivedAddress) {
    throw new Error(
      "TRON private key could not derive an address"
    );
  }

  if (derivedAddress !== treasuryAddress) {
    throw new Error(
      "TRON private key does not match treasury address"
    );
  }

  if (
    !transaction ||
    !transaction.raw_data ||
    !transaction.raw_data_hex ||
    !transaction.txID
  ) {
    throw new Error(
      "Invalid TRON transaction for signing"
    );
  }

  const signedTransaction =
    await tronWeb.trx.sign(
      transaction,
      privateKey
    );

  if (
    !signedTransaction ||
    signedTransaction.txID !== transaction.txID ||
    !signedTransaction.signature ||
    !Array.isArray(signedTransaction.signature) ||
    signedTransaction.signature.length === 0
  ) {
    throw new Error(
      "TRON transaction signing failed"
    );
  }

  return signedTransaction;
}

// =========================
// Wallet Ledger
// =========================
let wallet = {
  currency: "USDT",
  balance: 0,
  availableBalance: 0,
  lockedBalance: 0
};

let walletTransactions = [];

// =========================
// Bot / Analysis
// =========================
let realOrderLock = false;

let settings = {
  mode: "low-risk",
  capital: 1000
};

let priceHistory = [];

let cachedBTCPrice = null;
let cachedPriceTime = 0;
const PRICE_CACHE_MS = 15000;

// =========================
// BTC Price
// =========================
async function getBTCPrice() {
  const now = Date.now();

  if (
    cachedBTCPrice !== null &&
    now - cachedPriceTime < PRICE_CACHE_MS
  ) {
    return cachedBTCPrice;
  }

  try {
    const response = await fetch(
      "https://api.wallex.ir/v1/markets"
    );

    if (!response.ok) {
      throw new Error(`Wallex HTTP ${response.status}`);
    }

    const data = await response.json();
    const price = Number(
      data?.result?.symbols?.BTCUSDT?.stats?.lastPrice
    );

    if (!Number.isFinite(price) || price <= 0) {
      throw new Error("Invalid Wallex BTC price data");
    }

    cachedBTCPrice = price;
    cachedPriceTime = now;

    console.log("Wallex BTC/USDT price:", cachedBTCPrice);

    return cachedBTCPrice;

  } catch (error) {
    if (cachedBTCPrice !== null) {
      console.log(
        "Using cached BTC price:",
        cachedBTCPrice
      );

      return cachedBTCPrice;
    }

    throw error;
  }
}

// =========================
// =========================

// =========================
// Auto Trade User Check
// =========================
// =========================
// Auto Trade Active Users
// =========================
async function getAutoTradeUsers() {

  const result =
    await pool.query(`
      SELECT
        u.id AS user_id,
        u.telegram_id,
                w.trading_mode,
                w.trading_capital
      FROM users u
      INNER JOIN wallets w
        ON w.user_id = u.id
      WHERE w.auto_trade_enabled = TRUE
        AND u.telegram_id = $1
    `, [String(process.env.ADMIN_TELEGRAM_ID || "").trim()]);

  return result.rows;
}

async function isAutoTradeEnabled(userId) {

  const result =
    await pool.query(`
      SELECT auto_trade_enabled
      FROM wallets
      WHERE user_id = $1
      LIMIT 1
    `, [userId]);

  if (result.rows.length === 0) {
    return false;
  }

  return result.rows[0].auto_trade_enabled === true;
}

// =========================
// Auto Trade Real SELL
// =========================
async function executeAutoTradeSell(userId) {
  if (!(await isAdminAutoTradeUser(userId))) {
    console.log("AUTO TRADE BLOCKED: non-owner SELL");
    return {
      ok: false,
      action: "SELL_BLOCKED",
      message: "Auto trading is restricted to the owner account"
    };
  }


  if (!REAL_TRADE_ENABLED) {
    console.log("REAL TRADE DISABLED - SELL SKIPPED");
    return {
      ok: false,
      action: "SELL_SKIPPED",
      message: "Real trading is disabled"
    };
  }

  if (realOrderLock) {
    return {
      ok: false,
      action: "SELL_LOCKED",
      message: "Another real order is currently running"
    };
  }

  realOrderLock = true;

  let client;
  let autoTradeOrderId = null;
  let wallexResponseData = null;

  let wallexOrderId = null;
  let wallexRequestStarted = false;
  let executedQty = 0;
  let executedPrice = 0;
  let sellValue = 0;
  let wallexOrderStatus = null;

  try {
    client = await pool.connect();

    await client.query("BEGIN");

    const tradeResult =
      await client.query(`
        SELECT
          id,
          symbol,
          side,
          price,
          quantity,
          amount,
          status,
          wallex_order_id
        FROM trades
        WHERE user_id = $1
          AND side = 'BUY'
          AND status = 'OPEN'
        ORDER BY id DESC
        LIMIT 1
        FOR UPDATE
      `, [userId]);

    if (tradeResult.rows.length === 0) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        message: "No open trade found"
      };
    }

    const trade = tradeResult.rows[0];

    const activeOrderResult = await client.query(`
      SELECT id, status
      FROM auto_trade_orders
      WHERE trade_id = $1
        AND side = 'SELL'
        AND status IN ('RESERVED', 'SUBMITTED', 'RECONCILIATION_REQUIRED')
      LIMIT 1
    `, [trade.id]);

    if (activeOrderResult.rows.length > 0) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        action: "SELL_BLOCKED",
        status: activeOrderResult.rows[0].status,
        message: "An existing SELL order requires reconciliation"
      };
    }

    const quantity = Number(trade.quantity);
    const buyAmount = Number(trade.amount);

    if (
      !Number.isFinite(quantity) || quantity <= 0 ||
      !Number.isFinite(buyAmount) || buyAmount <= 0
    ) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        message: "Invalid BTC quantity"
      };
    }

    // دریافت قیمت OTC فروش از Wallex
    const otcQuote =
      await getWallexOtcSellPrice();

    const sellPrice =
      Number(otcQuote.price);

    if (!Number.isFinite(sellPrice) || sellPrice <= 0) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        message: "Invalid Wallex OTC SELL price"
      };
    }

    // بررسی موجودی واقعی BTC در Wallex قبل از SELL
    const wallexBalance =
      await getWallexTradingBalance();

    const wallexAvailableBTC =
      Math.max(
        0,
        wallexBalance.btcValue -
        wallexBalance.btcLocked
      );

    if (


      !Number.isFinite(wallexAvailableBTC) ||


      wallexAvailableBTC + 1e-8 < quantity


    ) {


      await client.query("ROLLBACK");


      return {


        ok: false,


        message: "Insufficient Wallex BTC balance for full sale"


      };


    }

    const sellQuantity = quantity;

    const requestData = {
      symbol: "BTCUSDT",
      side: "SELL",
      amount: sellQuantity.toFixed(8)
    };

    const orderInsert = await client.query(`
      INSERT INTO auto_trade_orders
        (user_id, trade_id, side, symbol, idempotency_key,
         requested_amount, reserved_amount, status, request_data)
      VALUES ($1, $2, 'SELL', $3, $4, $5, 0, 'RESERVED', $6::jsonb)
      RETURNING id
    `, [
      userId,
      trade.id,
      trade.symbol || "BTC/USDT",
      require("crypto").randomUUID(),
      sellQuantity,
      JSON.stringify(requestData)
    ]);

    autoTradeOrderId = orderInsert.rows[0].id;
    await client.query("COMMIT");

    const submittedOrder = await client.query(`
      UPDATE auto_trade_orders
      SET status = 'SUBMITTED',
          submitted_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND status = 'RESERVED'
    `, [autoTradeOrderId]);

    if (submittedOrder.rowCount !== 1) {
      throw new Error("SELL order submission update failed");
    }

    // Mark uncertainty only when the HTTP request is about to start.
    const wallexResult =
      await placeWallexOtcSell(sellQuantity, () => {
        wallexRequestStarted = true;
      });
    wallexResponseData = wallexResult || null;

    const wallexPersistResult = await pool.query(`
      UPDATE auto_trade_orders
      SET wallex_order_id = COALESCE($1, wallex_order_id),
          wallex_status = $2,
          response_data = $3::jsonb,
          updated_at = NOW()
      WHERE id = $4 AND status = 'SUBMITTED'
    `, [
      wallexResult?.result?.clientOrderId || null,
      wallexResult?.result?.status || null,
      JSON.stringify(wallexResult ?? null),
      autoTradeOrderId
    ]);

    if (wallexPersistResult.rowCount !== 1) {
      throw new Error("SELL Wallex response persistence failed; reconciliation required");
    }

    const wallexOrder =
      wallexResult?.result;

    if (!wallexOrder) {
      throw new Error(
        "Wallex SELL response missing; reconciliation required"
      );
    }

    wallexOrderId =
      wallexOrder.clientOrderId || null;

    executedQty =
      Number(wallexOrder.executedQty || 0);

    executedPrice = Number(wallexOrder.executedPrice);
    sellValue = Number(wallexOrder.executedSum);
    wallexOrderStatus = wallexOrder.status || null;

    if (
      wallexOrderStatus !== "FILLED" ||
      Number(wallexOrder.executedPercent) !== 100 ||
      wallexOrder.active !== false ||
      !wallexOrderId ||
      !Number.isFinite(executedQty) ||
      executedQty <= 0 ||
      Math.abs(executedQty - sellQuantity) > 0.00000001 ||
      !Number.isFinite(executedPrice) ||
      executedPrice <= 0 ||
      !Number.isFinite(sellValue) ||
      sellValue <= 0
    ) {
      throw new Error("Wallex SELL not fully confirmed; reconciliation required");
    }

    const fills = wallexOrder.fills;

    if (!Array.isArray(fills) || fills.length === 0) {
      throw new Error("Wallex SELL fee data missing; reconciliation required");
    }

    let grossFillQty = 0;
    let feeUSDT = 0;

    for (const fill of fills) {
      const fillQty = Number(fill.quantity);
      const fee = Number(fill.fee);
      const feeAsset = String(fill.feeAsset || "").toUpperCase();

      if (
        !Number.isFinite(fillQty) || fillQty <= 0 ||
        !Number.isFinite(fee) || fee < 0
      ) {
        throw new Error("Invalid Wallex SELL fill data");
      }

      grossFillQty += fillQty;

      if (feeAsset === "USDT") {
        feeUSDT += fee;
      } else {
        throw new Error("Unsupported SELL fee asset; reconciliation required");
      }
    }

    if (
      Math.abs(grossFillQty - executedQty) > 0.00000001 ||
      !Number.isFinite(feeUSDT) ||
      feeUSDT >= sellValue
    ) {
      throw new Error("Wallex SELL fill or fee mismatch");
    }

    const netSellValue = sellValue - feeUSDT;
    const profit = netSellValue - buyAmount;

    await client.query("BEGIN");

    const walletResult =
      await client.query(`
        SELECT
          id,
          balance,
          locked_balance,
          currency
        FROM wallets
        WHERE user_id = $1
        FOR UPDATE
      `, [userId]);

    if (walletResult.rows.length === 0) {
      await client.query("ROLLBACK");
      throw new Error("Wallet not found after confirmed Wallex SELL");
    }

    const wallet = walletResult.rows[0];

    const balance =
      Number(wallet.balance);

    const lockedBalance =
      Number(wallet.locked_balance);

    if (
      !Number.isFinite(balance) || balance < 0 ||
      !Number.isFinite(lockedBalance) ||
      lockedBalance + 1e-8 < buyAmount
    ) {
      throw new Error("SELL locked balance mismatch; reconciliation required");
    }

    const newLockedBalance =
      Math.max(
        0,
        lockedBalance - buyAmount
      );

    const newBalance =
      balance + profit;

    const closedTradeResult =
      await client.query(`
        UPDATE trades
        SET
          price = $1,
          quantity = $2,
          amount = $3,
          profit = $4,
          status = 'CLOSED',
          closed_at = NOW(),
          wallex_order_id = $5,
          wallex_order_status = $6,
          reconciliation_status = 'PENDING'
        WHERE id = $7
        RETURNING
          id,
          user_id,
          symbol,
          side,
          price,
          quantity,
          amount,
          profit,
          status,
          wallex_order_id,
          created_at,
          closed_at
      `, [
        executedPrice,
        executedQty,
        netSellValue,
        profit,
        wallexOrderId,
        wallexOrderStatus,
        trade.id
      ]);

    if (closedTradeResult.rowCount !== 1) {
      throw new Error("SELL trade closure failed; reconciliation required");
    }

    const updatedWallet = await client.query(`
      UPDATE wallets
      SET
        balance = $1,
        locked_balance = $2,
        updated_at = NOW()
      WHERE id = $3
    `, [
      newBalance,
      newLockedBalance,
      wallet.id
    ]);

    if (updatedWallet.rowCount !== 1) {
      throw new Error("SELL wallet update failed; reconciliation required");
    }

    await client.query(`
      INSERT INTO wallet_transactions
        (
          user_id,
          type,
          amount,
          currency,
          status,
          description
        )
      VALUES
        (
          $1,
          'TRADE_SELL',
          $2,
          $3,
          'COMPLETED',
          'AI Auto Trade SELL - Wallex OTC'
        )
    `, [
      userId,
      netSellValue,
      wallet.currency
    ]);

    const completedOrder = await client.query(`
      UPDATE auto_trade_orders
      SET executed_qty = $1,
          executed_price = $2,
          executed_sum = $3,
          wallex_order_id = $4,
          wallex_status = $5,
          status = 'COMPLETED',
          response_data = $6::jsonb,
          updated_at = NOW(),
          completed_at = NOW()
      WHERE id = $7 AND status = 'SUBMITTED'
    `, [
      executedQty,
      executedPrice,
      sellValue,
      wallexOrderId,
      wallexOrderStatus,
      JSON.stringify(wallexResponseData),
      autoTradeOrderId
    ]);

    if (completedOrder.rowCount !== 1) {
      throw new Error("SELL order completion update failed; reconciliation required");
    }

    await client.query("COMMIT");

    console.log(
      `AUTO TRADE SELL WALLEX SUCCESS: user=${userId} order=${wallexOrderId} amount=${sellValue.toFixed(8)} price=${executedPrice} quantity=${executedQty.toFixed(8)} profit=${profit.toFixed(8)}`
    );

    return {
      ok: true,
      action: "SELL",
      userId,
      wallexOrderId,
      sellPrice: executedPrice,
      sellValue: netSellValue,
      grossSellValue: sellValue,
      feeUSDT,
      quantity: executedQty,
      profit,
      status: wallexOrder.status,
      balance: newBalance,
      availableBalance:
        newBalance - newLockedBalance,
      lockedBalance:
        newLockedBalance,
      currency:
        wallet.currency,
      trade:
        closedTradeResult.rows[0]
    };

  } catch (error) {

    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
    }

    if (autoTradeOrderId) {
      try {
        if (client) {
          client.release();
          client = null;
        }
        client = await pool.connect();

        await client.query(`
          UPDATE auto_trade_orders
          SET status = CASE
                WHEN $1 THEN 'RECONCILIATION_REQUIRED'
                ELSE 'FAILED'
              END,
              wallex_order_id = COALESCE($2, wallex_order_id),
              wallex_status = COALESCE($3, wallex_status),
              executed_qty = $4,
              executed_price = $5,
              executed_sum = $6,
              response_data = CASE
                WHEN $7::jsonb IS NULL THEN response_data
                ELSE $7::jsonb
              END,
              error_message = $8,
              updated_at = NOW()
          WHERE id = $9 AND status <> 'COMPLETED'
        `, [
          wallexRequestStarted,
          wallexOrderId,
          wallexOrderStatus,
          executedQty,
          executedPrice,
          sellValue,
          wallexResponseData ? JSON.stringify(wallexResponseData) : null,
          error.message,
          autoTradeOrderId
        ]);
      } catch (updateError) {
        console.log("AUTO TRADE SELL ORDER STATUS UPDATE ERROR:", updateError.message);
      }
    }

    console.log(
      "AUTO TRADE SELL ERROR:",
      error.message,
      wallexOrderId
        ? `order=${wallexOrderId}`
        : ""
    );

    if (wallexOrderId || wallexRequestStarted) {
      return {
        ok: false,
        action: "SELL",
        status: "RECONCILIATION_REQUIRED",
        message:
          "Wallex SELL outcome is unknown or local database update failed. Manual reconciliation required.",
        wallexOrderId,
        wallexOrderStatus,
        executedQty,
        executedPrice,
        sellValue,
        error: error.message
      };
    }

    return {
      ok: false,
      message: "Auto trade sell error"
    };

  } finally {

    realOrderLock = false;

    if (client) {
      client.release();
    }
  }
}

// =========================
// Internal AI Analysis
// =========================
async function getAIAnalysis() {

  const price = await getBTCPrice();

  if (
    priceHistory.length === 0 ||
    priceHistory[priceHistory.length - 1] !== price
  ) {
    priceHistory.push(price);
  }

  if (priceHistory.length > 10) {
    priceHistory.shift();
  }

  let signal = "WAIT";
  let risk = "LOW";
  let confidence = 60;
  let trend = "NEUTRAL";

  if (priceHistory.length >= 3) {

    const firstPrice = priceHistory[0];
    const previousPrice =
      priceHistory[priceHistory.length - 2];

    const changePercent =
      ((price - firstPrice) / firstPrice) * 100;

    const recentChangePercent =
      ((price - previousPrice) / previousPrice) * 100;

    const risingSamples =
      priceHistory.filter(
        (value, index) =>
          index > 0 &&
          value > priceHistory[index - 1]
      ).length;

    const fallingSamples =
      priceHistory.filter(
        (value, index) =>
          index > 0 &&
          value < priceHistory[index - 1]
      ).length;

    console.log(
      `AI SIGNAL CHECK: first=${firstPrice} current=${price} change=${changePercent.toFixed(4)}% recent=${recentChangePercent.toFixed(4)}% rising=${risingSamples} falling=${fallingSamples}`
    );

    if (
      changePercent > 0.30 &&
      risingSamples >= fallingSamples &&
      recentChangePercent >= 0
    ) {

      trend = "UP";

      confidence =
        Math.min(
          85,
          Math.round(
            70 + changePercent * 8
          )
        );

      signal =
        confidence >= 70
          ? "CHECK_BUY"
          : "WAIT";

    } else if (
      changePercent < -0.15 &&
      fallingSamples > risingSamples
    ) {

      trend = "DOWN";
      signal = "WAIT";
      confidence = 70;

    } else {

      trend = "NEUTRAL";
      signal = "WAIT";
      confidence = 60;
    }
  }

  return {
    symbol: "BTC/USDT",
    price,
    signal,
    risk,
    confidence,
    trend,
    samples: priceHistory.length
  };
}


// =========================
// Wallex API - READ ONLY
// =========================

async function getWallexBalance() {
  if (!WALLEX_API_KEY) {
    throw new Error("WALLEX_API_KEY is not configured");
  }

  const response = await fetch(
    "https://api.wallex.ir/v1/account/balances",
    {
      headers: {
        "X-API-Key": WALLEX_API_KEY
      }
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(`Wallex API ${response.status}: ${text}`);
  }

  return JSON.parse(text);
}

// =========================
// Wallex Trading Balance - READ ONLY
// =========================

async function getWallexTradingBalance() {
  const data = await getWallexBalance();

  const balances =
    data?.result?.balances ||
    {};

  const usdt = balances.USDT || {};
  const btc = balances.BTC || {};

  const usdtValue = Number(usdt.value || 0);
  const usdtLocked = Number(usdt.locked || 0);

  const btcValue = Number(btc.value || 0);
  const btcLocked = Number(btc.locked || 0);

  return {
    usdtValue,
    usdtLocked,
    btcValue,
    btcLocked
  };
}

// =========================
// Wallex OTC BUY PRICE
// =========================
async function getWallexOtcBuyPrice() {
  if (!WALLEX_API_KEY) {
    throw new Error("WALLEX_API_KEY is not configured");
  }

  const response = await fetch(
    "https://api.wallex.ir/v1/account/otc/price?symbol=BTCUSDT&side=BUY",
    {
      headers: {
        "X-API-Key": WALLEX_API_KEY
      }
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `Wallex OTC PRICE ${response.status}: ${text}`
    );
  }

  const data = JSON.parse(text);

  const price = Number(data?.result?.price);
  const expiresAt = data?.result?.price_expires_at;

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Invalid Wallex OTC BUY price");
  }

  if (!expiresAt) {
    throw new Error("Wallex OTC BUY price expiration missing");
  }

  return {
    price,
    expiresAt
  };
}

// =========================
// Wallex OTC BUY - REAL ORDER
// =========================
async function placeWallexOtcBuy(amount, onRequestStart = () => {}) {
  if (!REAL_TRADE_ENABLED) throw new Error("REAL TRADING DISABLED");
  if (!WALLEX_API_KEY) {
    throw new Error("WALLEX_API_KEY is not configured");
  }

  if (!Number.isFinite(amount) || amount < 2) {
    throw new Error("Invalid OTC BUY amount: minimum is 2 USDT");
  }

  onRequestStart();

  const response = await fetch(
    "https://api.wallex.ir/v1/account/otc/orders",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": WALLEX_API_KEY
      },
      body: JSON.stringify({
        symbol: "BTCUSDT",
        side: "BUY",
        amount: amount.toFixed(8)
      })
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(`Wallex OTC BUY ${response.status}: ${text}`);
  }

  const data = JSON.parse(text);

  if (!data?.success) {
    throw new Error(
      `Wallex OTC BUY failed: ${data?.message || "Unknown error"}`
    );
  }

  return data;
}

// =========================
// Auto Trade Real BUY
// =========================
async function executeAutoTradeBuy(userId, maxAmount) {
  if (!(await isAdminAutoTradeUser(userId))) {
    console.log("AUTO TRADE BLOCKED: non-owner BUY");
    return {
      ok: false,
      action: "BUY_BLOCKED",
      message: "Auto trading is restricted to the owner account"
    };
  }


  if (!REAL_TRADE_ENABLED) {
    console.log("REAL TRADE DISABLED - BUY SKIPPED");
    return {
      ok: false,
      action: "BUY_SKIPPED",
      message: "Real trading is disabled"
    };
  }

  if (realOrderLock) {
    return {
      ok: false,
      action: "BUY_LOCKED",
      message: "Another real order is currently running"
    };
  }

  realOrderLock = true;

  let client;

  let wallexResponseData = null;
  let wallexOrderId = null;
  let wallexRequestStarted = false;
  let executedQty = 0;
  let executedPrice = 0;
  let executedSum = 0;
  let wallexOrderStatus = null;
  let amount = 0;
  let reservationAmount = 0;
  let reservationWalletId = null;
  let autoTradeOrderId = null;
  let reservationCreated = false;

  try {
    if (!Number.isFinite(Number(maxAmount)) || Number(maxAmount) < 2) {
      return {
        ok: false,
        message: "Invalid auto trade BUY amount"
      };
    }

    const wallexBalance =
      await getWallexTradingBalance();

    const wallexAvailableUSDT =
      Math.max(
        0,
        wallexBalance.usdtValue -
        wallexBalance.usdtLocked
      );

    const otcQuote =
      await getWallexOtcBuyPrice();

    const expiresAtMs = Date.parse(otcQuote.expiresAt);

    if (
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= Date.now()
    ) {
      return {
        ok: false,
        message: "Wallex OTC BUY price expired"
      };
    }

    // رزرو اتمیک موجودی پیش از ارسال سفارش به والکس
    client = await pool.connect();
    await client.query("BEGIN");

    const reservationWalletResult = await client.query(`
      SELECT id, balance, locked_balance, currency
      FROM wallets
      WHERE user_id = $1
      FOR UPDATE
    `, [userId]);

    if (reservationWalletResult.rows.length === 0) {
      await client.query("ROLLBACK");
      return { ok: false, message: "Wallet not found" };
    }

    const reservationWallet = reservationWalletResult.rows[0];

    const activeBuyOrder = await client.query(`
      SELECT id, status
      FROM auto_trade_orders
      WHERE user_id = $1
        AND side = 'BUY'
        AND status IN ('RESERVED', 'SUBMITTED', 'RECONCILIATION_REQUIRED')
      ORDER BY id DESC
      LIMIT 1
      FOR UPDATE
    `, [userId]);

    if (activeBuyOrder.rows.length > 0) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        action: "BUY_RECONCILIATION_BLOCKED",
        message: "An earlier BUY order is still active or requires reconciliation"
      };
    }

    const reservationBalance = Number(reservationWallet.balance);
    const reservationLockedBalance = Number(reservationWallet.locked_balance);
    const internalAvailableUSDT =
      Math.max(0, reservationBalance - reservationLockedBalance);

    amount = Math.min(
      Number(maxAmount),
      internalAvailableUSDT,
      wallexAvailableUSDT
    );

    if (!Number.isFinite(amount) || amount < 2) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        message: "Insufficient available USDT balance"
      };
    }

    reservationAmount = amount;
    reservationWalletId = reservationWallet.id;

    const idempotencyKey = crypto.randomUUID();

    const orderInsert = await client.query(`
      INSERT INTO auto_trade_orders
        (user_id, side, symbol, idempotency_key,
         requested_amount, reserved_amount, status)
      VALUES ($1, 'BUY', 'BTC/USDT', $2, $3, $3, 'RESERVED')
      RETURNING id
    `, [userId, idempotencyKey, amount]);

    autoTradeOrderId = orderInsert.rows[0].id;

    const reservedWallet = await client.query(`
      UPDATE wallets
      SET locked_balance = locked_balance + $1,
          updated_at = NOW()
      WHERE id = $2
    `, [amount, reservationWallet.id]);

    if (reservedWallet.rowCount !== 1) {
      throw new Error("BUY reservation wallet update failed");
    }

    await client.query("COMMIT");
    reservationCreated = true;

    const submittedOrder = await client.query(`
      UPDATE auto_trade_orders
      SET status = 'SUBMITTED',
          submitted_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND status = 'RESERVED'
    `, [autoTradeOrderId]);

    if (submittedOrder.rowCount !== 1) {
      throw new Error("BUY order submission update failed");
    }

    client.release();
    client = null;

    const wallexResult = await placeWallexOtcBuy(amount, () => {
      wallexRequestStarted = true;
    });
    wallexResponseData = wallexResult || null;

    const wallexPersistResult = await pool.query(`
      UPDATE auto_trade_orders
      SET wallex_order_id = COALESCE($1, wallex_order_id),
          wallex_status = $2,
          response_data = $3::jsonb,
          updated_at = NOW()
      WHERE id = $4 AND status = 'SUBMITTED'
    `, [
      wallexResult?.result?.clientOrderId || null,
      wallexResult?.result?.status || null,
      JSON.stringify(wallexResponseData ?? null),
      autoTradeOrderId
    ]);

    if (wallexPersistResult.rowCount !== 1) {
      throw new Error("BUY Wallex response persistence failed; reconciliation required");
    }

    const wallexOrder = wallexResult?.result;

    if (!wallexOrder) {
      throw new Error("Wallex BUY response missing; reconciliation required");
    }

    wallexOrderId =
      wallexOrder.clientOrderId || null;

    executedQty =
      Number(wallexOrder.executedQty || 0);

    executedPrice =
      Number(
        wallexOrder.executedPrice ||
        otcQuote.price
      );

    executedSum = Number(wallexOrder.executedSum);

    wallexOrderStatus =
      wallexOrder.status || null;

    if (
      wallexOrder.status !== "FILLED" ||
      Number(wallexOrder.executedPercent) !== 100 ||
      wallexOrder.active !== false ||
      !wallexOrder.clientOrderId
    ) {
      throw new Error("Wallex BUY is not fully confirmed; reconciliation required");
    }

    if (
      !Number.isFinite(executedQty) ||
      executedQty <= 0
    ) {
      throw new Error("Wallex BUY execution is unconfirmed");
    }

    if (
      !Number.isFinite(executedSum) ||
      executedSum <= 0
    ) {
      throw new Error("Invalid Wallex BUY value; reconciliation required");
    }

    const fills = wallexOrder.fills;

    if (!Array.isArray(fills) || fills.length === 0) {
      throw new Error("Wallex BUY fee data missing; reconciliation required");
    }

    let grossFillQty = 0;
    let feeBTC = 0;
    let feeUSDT = 0;

    for (const fill of fills) {
      const fillQty = Number(fill.quantity);
      const fee = Number(fill.fee);
      const feeAsset = String(fill.feeAsset || "").toUpperCase();

      if (
        !Number.isFinite(fillQty) ||
        fillQty <= 0 ||
        !Number.isFinite(fee) ||
        fee < 0
      ) {
        throw new Error("Invalid Wallex BUY fill data");
      }

      grossFillQty += fillQty;

      if (feeAsset === "BTC") {
        feeBTC += fee;
      } else if (feeAsset === "USDT") {
        feeUSDT += fee;
      } else {
        throw new Error("Unsupported BUY fee asset; reconciliation required");
      }
    }

    if (
      Math.abs(grossFillQty - executedQty) > 0.00000001 ||
      feeBTC >= executedQty
    ) {
      throw new Error("Wallex BUY fill quantity mismatch");
    }

    executedQty -= feeBTC;
    executedSum += feeUSDT;
    executedPrice = executedSum / executedQty;

    if (
      !Number.isFinite(executedQty) ||
      executedQty <= 0 ||
      !Number.isFinite(executedSum) ||
      executedSum <= 0 ||
      executedSum > reservationAmount + 0.00000001 ||
      !Number.isFinite(executedPrice) ||
      executedPrice <= 0
    ) {
      throw new Error("Invalid net Wallex BUY execution");
    }

    client = await pool.connect();

    await client.query("BEGIN");

    const walletResult = await client.query(`
      SELECT
        id,
        balance,
        locked_balance,
        currency
      FROM wallets
      WHERE user_id = $1
      FOR UPDATE
    `, [userId]);

    if (walletResult.rows.length === 0) {
      await client.query("ROLLBACK");
      throw new Error("Wallet not found after confirmed Wallex BUY");
    }

    const wallet = walletResult.rows[0];

    const balance =
      Number(wallet.balance);

    const lockedBalance =
      Number(wallet.locked_balance);

    const tradeResult = await client.query(`
      INSERT INTO trades
      (
        user_id,
        symbol,
        side,
        price,
        quantity,
        amount,
        profit,
        status,
        wallex_order_id,
        wallex_order_status,
        reconciliation_status
      )
      VALUES
      (
        $1,
        'BTC/USDT',
        'BUY',
        $2,
        $3,
        $4,
        0,
        'OPEN',
        $5,
        $6,
        'PENDING'
      )
      RETURNING
        id,
        user_id,
        symbol,
        side,
        price,
        quantity,
        amount,
        profit,
        status,
        wallex_order_id,
        wallex_order_status,
        reconciliation_status,
        created_at
    `, [
      userId,
      executedPrice,
      executedQty,
      executedSum,
      wallexOrderId,
      wallexOrderStatus
    ]);

    if (
      !Number.isFinite(balance) ||
      balance < 0 ||
      !Number.isFinite(lockedBalance) ||
      lockedBalance + 1e-8 < reservationAmount
    ) {
      throw new Error("BUY reservation balance mismatch");
    }

    const completedOrder = await client.query(`
      UPDATE auto_trade_orders
      SET trade_id = $1,
          executed_qty = $2,
          executed_price = $3,
          executed_sum = $4,
          wallex_order_id = $5,
          wallex_status = $6,
          status = 'COMPLETED',
          response_data = $7::jsonb,
          updated_at = NOW(),
          completed_at = NOW()
      WHERE id = $8 AND status = 'SUBMITTED'
    `, [
      tradeResult.rows[0].id,
      executedQty,
      executedPrice,
      executedSum,
      wallexOrderId,
      wallexOrderStatus,
      JSON.stringify(wallexOrder),
      autoTradeOrderId
    ]);

    if (completedOrder.rowCount !== 1) {
      throw new Error("BUY order completion update failed; reconciliation required");
    }

    const newLockedBalance =
      Math.max(0, lockedBalance - reservationAmount + executedSum);

    const updatedWallet = await client.query(`
      UPDATE wallets
      SET
        locked_balance = $1,
        updated_at = NOW()
      WHERE id = $2
    `, [
      newLockedBalance,
      wallet.id
    ]);

    if (updatedWallet.rowCount !== 1) {
      throw new Error("BUY wallet balance update failed; reconciliation required");
    }

    await client.query(`
      INSERT INTO wallet_transactions
      (
        user_id,
        type,
        amount,
        currency,
        status,
        description
      )
      VALUES
      (
        $1,
        'TRADE_BUY',
        $2,
        $3,
        'COMPLETED',
        'AI Auto Trade BUY - Wallex OTC'
      )
    `, [
      userId,
      executedSum,
      wallet.currency
    ]);

    await client.query("COMMIT");

    console.log(
      `AUTO TRADE BUY WALLEX SUCCESS: user=${userId} order=${wallexOrderId} amount=${executedSum.toFixed(8)} price=${executedPrice} quantity=${executedQty.toFixed(8)}`
    );

    return {
      ok: true,
      action: "BUY",
      userId,
      wallexOrderId,
      buyPrice: executedPrice,
      buyValue: executedSum,
      quantity: executedQty,
      status: wallexOrder.status,
      balance,
      availableBalance:
        balance - newLockedBalance,
      lockedBalance:
        newLockedBalance,
      currency: wallet.currency,
      trade:
        tradeResult.rows[0]
    };

  } catch (error) {

    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
    }

    if (reservationCreated && autoTradeOrderId) {
      try {
        if (!client) client = await pool.connect();

        if (wallexRequestStarted) {
          await client.query(`
            UPDATE auto_trade_orders
            SET status = 'RECONCILIATION_REQUIRED',
                wallex_order_id = COALESCE($2, wallex_order_id),
                wallex_status = COALESCE($3, wallex_status),
                response_data = CASE
                  WHEN $4::jsonb IS NULL THEN response_data
                  ELSE $4::jsonb
                END,
                error_message = $1,
                updated_at = NOW()
            WHERE id = $5
              AND status <> 'COMPLETED'
          `, [
            error.message,
            wallexResponseData?.result?.clientOrderId || wallexOrderId,
            wallexResponseData?.result?.status || wallexOrderStatus,
            wallexResponseData ? JSON.stringify(wallexResponseData) : null,
            autoTradeOrderId
          ]);
        } else {
          await client.query("BEGIN");
          await client.query(`
            UPDATE wallets
            SET locked_balance =
                  GREATEST(0, locked_balance - $1),
                updated_at = NOW()
            WHERE id = $2
          `, [reservationAmount, reservationWalletId]);

          await client.query(`
            UPDATE auto_trade_orders
            SET status = 'FAILED',
                reserved_amount = 0,
                error_message = $1,
                updated_at = NOW()
            WHERE id = $2
          `, [error.message, autoTradeOrderId]);

          await client.query("COMMIT");
        }
      } catch (reconcileError) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        console.log(
          "BUY RESERVATION RECONCILIATION ERROR:",
          reconcileError.message
        );
      }
    }

    console.log(
      "AUTO TRADE BUY ERROR:",
      error.message,
      wallexOrderId
        ? `order=${wallexOrderId}`
        : ""
    );

    if (wallexOrderId || wallexRequestStarted) {
      return {
        ok: false,
        action: "BUY",
        status: "RECONCILIATION_REQUIRED",
        message:
          "Wallex BUY outcome is unknown or local database update failed. Manual reconciliation required.",
        wallexOrderId,
        wallexOrderStatus,
        executedQty,
        executedPrice,
        executedSum,
        error: error.message
      };
    }

    return {
      ok: false,
      message: "Auto trade buy error"
    };

  } finally {

    realOrderLock = false;

    if (client) {
      client.release();
    }
  }
}

// =========================
// Wallex OTC SELL PRICE
// =========================
async function getWallexOtcSellPrice() {
  if (!WALLEX_API_KEY) {
    throw new Error("WALLEX_API_KEY is not configured");
  }

  const response = await fetch(
    "https://api.wallex.ir/v1/account/otc/price?symbol=BTCUSDT&side=SELL",
    {
      headers: {
        "X-API-Key": WALLEX_API_KEY
      }
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `Wallex OTC SELL PRICE ${response.status}: ${text}`
    );
  }

  const data = JSON.parse(text);

  const price = Number(data?.result?.price);
  const expiresAt = data?.result?.price_expires_at;

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Invalid Wallex OTC SELL price");
  }

  if (!expiresAt) {
    throw new Error("Wallex OTC SELL price expiration missing");
  }

  return {
    price,
    expiresAt
  };
}

// =========================
// Wallex OTC SELL - REAL ORDER
// =========================
async function placeWallexOtcSell(amount, onRequestStart = () => {}) {
  if (!REAL_TRADE_ENABLED) throw new Error("REAL TRADING DISABLED");
  if (!WALLEX_API_KEY) {
    throw new Error("WALLEX_API_KEY is not configured");
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Invalid OTC SELL amount");
  }

  onRequestStart();

  const response = await fetch(
    "https://api.wallex.ir/v1/account/otc/orders",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": WALLEX_API_KEY
      },
      body: JSON.stringify({
        symbol: "BTCUSDT",
        side: "SELL",
        amount: amount.toFixed(8)
      })
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `Wallex OTC SELL ${response.status}: ${text}`
    );
  }

  const data = JSON.parse(text);

  if (!data?.success) {
    throw new Error(
      `Wallex OTC SELL failed: ${data?.message || "Unknown error"}`
    );
  }

  return data;
}

// HTTP Server
// =========================
// User Auto Trade Runner
// =========================
async function runUserAutoTrade() {
  try {
    const users = await getAutoTradeUsers();

    if (!users.length) {
      return;
    }

    for (const user of users) {
      try {
        const enabled =
          await isAutoTradeEnabled(user.user_id);

        if (!enabled) {
          continue;
        }

        const analysis =
          await getAIAnalysis();

        if (
          !analysis ||
          !Number.isFinite(Number(analysis.price))
        ) {
          console.log(
            `AUTO TRADE SKIP: invalid analysis user=${user.user_id}`
          );
          continue;
        }

        const price =
          Number(analysis.price);

        const openTradeResult =
          await pool.query(`
            SELECT
              id,
              price,
              quantity,
              amount
            FROM trades
            WHERE user_id = $1
              AND side = 'BUY'
              AND status = 'OPEN'
            ORDER BY id DESC
            LIMIT 1
          `, [user.user_id]);

        const openTrade =
          openTradeResult.rows[0] || null;

        // =========================
        // AUTO SELL
        // =========================
        if (openTrade) {
          const buyPrice =
            Number(openTrade.price);

          if (
            Number.isFinite(buyPrice) &&
            buyPrice > 0
          ) {
            const changePercent =
              ((price - buyPrice) / buyPrice) * 100;

            const tradingMode = String(
              user.trading_mode || "LOW"
            ).toUpperCase();

            const sellProfitTarget =
              tradingMode === "HIGH" ? 1 : 0.5;

            const sellLossLimit =
              tradingMode === "LOW"
                ? -0.5
                : tradingMode === "HIGH"
                  ? -2
                  : -1;

            console.log(
              `AUTO TRADE CHECK: user=${user.user_id} mode=${tradingMode} change=${changePercent.toFixed(4)}% profitTarget=${sellProfitTarget}% lossLimit=${sellLossLimit}%`
            );

            if (
              changePercent >= sellProfitTarget ||
              changePercent <= sellLossLimit
            ) {
              const sellResult =
                await executeAutoTradeSell(
                  user.user_id
                );

              console.log(
                `AUTO TRADE SELL RESULT: user=${user.user_id} ok=${sellResult.ok} message=${sellResult.message || ""}`
              );
            }
          }

          continue;
        }

        // =========================
        // AUTO BUY
        // =========================
        const tradingMode = String(user.trading_mode || "LOW").toUpperCase();

        if (analysis.signal !== "CHECK_BUY") {
          continue;
        }

        const requiredConfidence =
          tradingMode === "LOW" ? 80 : 70;

        if (Number(analysis.confidence || 0) < requiredConfidence) {
          console.log(
            `AUTO TRADE BUY SKIP: user=${user.user_id} mode=${tradingMode} confidence=${analysis.confidence} required=${requiredConfidence}`
          );
          continue;
        }

        const wallexBalance =
          await getWallexTradingBalance();

        const wallexAvailableUSDT =
          Math.max(
            0,
            wallexBalance.usdtValue -
            wallexBalance.usdtLocked
          );

        // Maximum automatic trade size:
        // Maximum automatic trade size is controlled by the user trading capital.
        const tradeAmount =
          Math.min(
            Number(user.trading_capital || 0),
            wallexAvailableUSDT
          );

        if (tradeAmount < 2) {
          console.log(
            `AUTO TRADE BUY SKIP: user=${user.user_id} Wallex available USDT=${wallexAvailableUSDT.toFixed(8)}`
          );
          continue;
        }

        const buyResult =
          await executeAutoTradeBuy(
            user.user_id,
            tradeAmount
          );

        console.log(
          `AUTO TRADE BUY RESULT: user=${user.user_id} ok=${buyResult.ok} message=${buyResult.message || ""}`
        );

      } catch (userError) {

        console.log(
          `AUTO TRADE USER ERROR: user=${user.user_id} error=${userError.message}`
        );
      }
    }

  } catch (error) {

    console.error(
      "AUTO TRADE RUNNER ERROR:",
      error?.stack || error?.message || String(error) || JSON.stringify(error)
    );
  }
}

// =========================

// HTTP Server
// =========================

const server = http.createServer(
  async (req, res) => {

    res.setHeader(
      "Access-Control-Allow-Origin",
      "*"
    );

    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, OPTIONS"
    );

    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, X-Telegram-Init-Data"
    );

    if (req.method === "GET" && req.url === "/wallex-trading-balance") {
      const adminUser = getTelegramUserFromRequest(req);
      if (!adminUser) {
        res.writeHead(401, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({ok: false, message: "Telegram authentication required"}));
        return;
      }
      if (!isAdminTelegramUser(adminUser)) {
        res.writeHead(403, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({ok: false, message: "Admin access required"}));
        return;
      }

      try {
        const balance = await getWallexTradingBalance();

        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8"
        });

        res.end(JSON.stringify({
          ok: true,
          source: "wallex",
          balance
        }));

      } catch (error) {
        res.writeHead(500, {
          "Content-Type": "application/json; charset=utf-8"
        });

        res.end(JSON.stringify({
          ok: false,
          source: "wallex",
          error: error.message
        }));
      }

      return;
    }

    if (req.method === "GET" && req.url === "/wallex-balance") {
      const adminUser = getTelegramUserFromRequest(req);
      if (!adminUser) {
        res.writeHead(401, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({ok: false, message: "Telegram authentication required"}));
        return;
      }
      if (!isAdminTelegramUser(adminUser)) {
        res.writeHead(403, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({ok: false, message: "Admin access required"}));
        return;
      }

      try {
        const balance = await getWallexBalance();

        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8"
        });

        res.end(JSON.stringify({
          ok: true,
          source: "wallex",
          balance
        }));

      } catch (error) {
        res.writeHead(500, {
          "Content-Type": "application/json; charset=utf-8"
        });

        res.end(JSON.stringify({
          ok: false,
          source: "wallex",
          error: error.message
        }));
      }

      return;
    }

    if (req.method === "OPTIONS") {
      res.end();
      return;
    }

    // SECURE TRONLINK CALLBACK
    if (req.url.split("?")[0] === "/tronlink-callback") {
      let client;

      try {
        let payload = {};

        if (req.method === "POST") {
          const type = String(req.headers["content-type"] || "");
          if (!type.includes("application/json")) {
            res.writeHead(415, {"Content-Type":"application/json"});
            res.end(JSON.stringify({ok:false, message:"JSON required"}));
            return;
          }
          payload = await readJsonBody(req);
        } else if (req.method === "GET") {
          const parsed = new URL(req.url, "http://localhost");
          payload = Object.fromEntries(parsed.searchParams.entries());
        } else {
          res.writeHead(405, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Method not allowed"}));
          return;
        }

        const actionId = String(payload.actionId || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actionId)) {
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Invalid actionId"}));
          return;
        }

        const callbackCode = Number(payload.code);
        if (!Number.isInteger(callbackCode)) {
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Invalid callback code"}));
          return;
        }

        client = await pool.connect();
        await client.query("BEGIN");

        const found = await client.query(
          `SELECT action_id, user_id, purpose, expected_address,
                  challenge_message, status, expires_at, consumed_at
           FROM tronlink_auth_challenges
           WHERE action_id = $1
           FOR UPDATE`,
          [actionId]
        );

        if (!found.rows.length) {
          await client.query("ROLLBACK");
          res.writeHead(404, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Challenge not found"}));
          return;
        }

        const challenge = found.rows[0];

        if (challenge.status !== "PENDING" || challenge.consumed_at) {
          await client.query("ROLLBACK");
          res.writeHead(409, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Challenge already used"}));
          return;
        }

        if (new Date(challenge.expires_at) <= new Date()) {
          await client.query(
            `UPDATE tronlink_auth_challenges
             SET status = 'EXPIRED', consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId]
          );
          await client.query("COMMIT");
          res.writeHead(410, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Challenge expired"}));
          return;
        }

        if (callbackCode !== 0) {
          const failedStatus = callbackCode === 300 ? "CANCELLED" : "FAILED";
          await client.query(
            `UPDATE tronlink_auth_challenges
             SET status = $2, callback_code = $3, consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId, failedStatus, callbackCode]
          );
          await client.query("COMMIT");
          res.writeHead(200, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:true, status:failedStatus}));
          return;
        }

        if (challenge.purpose === "LOGIN") {
          const address = String(payload.address || "");

          if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
            await client.query("ROLLBACK");
            res.writeHead(400, {"Content-Type":"application/json"});
            res.end(JSON.stringify({ok:false, message:"Invalid TRON address"}));
            return;
          }

          await client.query(
            `UPDATE tronlink_auth_challenges
             SET verified_address = $2, callback_code = 0,
                 status = 'LOGIN_OK', consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId, address]
          );

          await client.query("COMMIT");
          res.writeHead(200, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:true, status:"LOGIN_OK"}));
          return;
        }

        if (challenge.purpose !== "SIGN" ||
            !challenge.expected_address ||
            !challenge.challenge_message ||
            typeof payload.signedData !== "string" ||
            !payload.signedData.trim()) {
          await client.query("ROLLBACK");
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Invalid signature callback"}));
          return;
        }

        const verifier = new TronWeb({
          fullHost: "https://api.trongrid.io"
        });

        const signerAddress = await verifier.trx.verifyMessageV2(
          challenge.challenge_message,
          payload.signedData
        );

        if (String(signerAddress) !== String(challenge.expected_address)) {
          await client.query(
            `UPDATE tronlink_auth_challenges
             SET status = 'FAILED', callback_code = 0, consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId]
          );
          await client.query("COMMIT");
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Signature address mismatch"}));
          return;
        }

        const userResult = await client.query(
          `SELECT telegram_id FROM users WHERE id = $1`,
          [challenge.user_id]
        );

        if (!userResult.rows.length) {
          throw new Error("Challenge user not found");
        }

        const adminAutoApprove = isAdminTelegramUser({
          id: String(userResult.rows[0].telegram_id)
        });
        const addressStatus = adminAutoApprove ? "APPROVED" : "PENDING";

        const walletResult = await client.query(
          `UPDATE wallets
           SET tron_address = $1,
               tron_network = 'TRC20',
               tron_address_status = $2,
               tron_address_updated_at = NOW(),
               tron_address_approved_at =
                 CASE WHEN $2 = 'APPROVED' THEN NOW() ELSE NULL END,
               tron_address_approved_by =
                 CASE WHEN $2 = 'APPROVED' THEN $3::BIGINT ELSE NULL END,
               updated_at = NOW()
           WHERE user_id = $4
           RETURNING id`,
          [
            signerAddress,
            addressStatus,
            adminAutoApprove ? String(userResult.rows[0].telegram_id) : null,
            challenge.user_id
          ]
        );

        if (!walletResult.rows.length) {
          throw new Error("Wallet not found for verified user");
        }

        await client.query(
          `UPDATE tronlink_auth_challenges
           SET verified_address = $2, callback_code = 0,
               status = 'VERIFIED', consumed_at = NOW()
           WHERE action_id = $1`,
          [actionId, signerAddress]
        );

        await client.query("COMMIT");
        res.writeHead(200, {"Content-Type":"application/json"});
        res.end(JSON.stringify({
          ok:true,
          status:"VERIFIED",
          addressStatus
        }));
      } catch (error) {
        if (client) {
          try { await client.query("ROLLBACK"); } catch (_) {}
        }
        console.error("TRONLINK CALLBACK ERROR:", error.message);
        if (!res.writableEnded) {
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Callback verification failed"}));
        }
      } finally {
        if (client) client.release();
      }

      return;
    }

    // =========================
    // =========================
    // AUTO TRADE CONTROL
    // =========================
    // AUTO TRADE CONTROL
    if (req.url.split("?")[0] === "/tronlink-callback") {
      let client;

      try {
        let payload = {};

        if (req.method === "POST") {
          const type = String(req.headers["content-type"] || "");
          if (!type.includes("application/json")) {
            res.writeHead(415, {"Content-Type":"application/json"});
            res.end(JSON.stringify({ok:false, message:"JSON required"}));
            return;
          }
          payload = await readJsonBody(req);
        } else if (req.method === "GET") {
          const parsed = new URL(req.url, "http://localhost");
          payload = Object.fromEntries(parsed.searchParams.entries());
        } else {
          res.writeHead(405, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Method not allowed"}));
          return;
        }

        const actionId = String(payload.actionId || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actionId)) {
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Invalid actionId"}));
          return;
        }

        const callbackCode = Number(payload.code);
        if (!Number.isInteger(callbackCode)) {
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Invalid callback code"}));
          return;
        }

        client = await pool.connect();
        await client.query("BEGIN");

        const found = await client.query(
          `SELECT action_id, user_id, purpose, expected_address,
                  challenge_message, status, expires_at, consumed_at
           FROM tronlink_auth_challenges
           WHERE action_id = $1
           FOR UPDATE`,
          [actionId]
        );

        if (!found.rows.length) {
          await client.query("ROLLBACK");
          res.writeHead(404, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Challenge not found"}));
          return;
        }

        const challenge = found.rows[0];

        if (challenge.status !== "PENDING" || challenge.consumed_at) {
          await client.query("ROLLBACK");
          res.writeHead(409, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Challenge already used"}));
          return;
        }

        if (new Date(challenge.expires_at) <= new Date()) {
          await client.query(
            `UPDATE tronlink_auth_challenges
             SET status = 'EXPIRED', consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId]
          );
          await client.query("COMMIT");
          res.writeHead(410, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Challenge expired"}));
          return;
        }

        if (callbackCode !== 0) {
          const failedStatus = callbackCode === 300 ? "CANCELLED" : "FAILED";
          await client.query(
            `UPDATE tronlink_auth_challenges
             SET status = $2, callback_code = $3, consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId, failedStatus, callbackCode]
          );
          await client.query("COMMIT");
          res.writeHead(200, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:true, status:failedStatus}));
          return;
        }

        if (challenge.purpose === "LOGIN") {
          const address = String(payload.address || "");

          if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
            await client.query("ROLLBACK");
            res.writeHead(400, {"Content-Type":"application/json"});
            res.end(JSON.stringify({ok:false, message:"Invalid TRON address"}));
            return;
          }

          await client.query(
            `UPDATE tronlink_auth_challenges
             SET verified_address = $2, callback_code = 0,
                 status = 'LOGIN_OK', consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId, address]
          );

          await client.query("COMMIT");
          res.writeHead(200, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:true, status:"LOGIN_OK"}));
          return;
        }

        if (challenge.purpose !== "SIGN" ||
            !challenge.expected_address ||
            !challenge.challenge_message ||
            typeof payload.signedData !== "string" ||
            !payload.signedData.trim()) {
          await client.query("ROLLBACK");
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Invalid signature callback"}));
          return;
        }

        const verifier = new TronWeb({
          fullHost: "https://api.trongrid.io"
        });

        const signerAddress = await verifier.trx.verifyMessageV2(
          challenge.challenge_message,
          payload.signedData
        );

        if (String(signerAddress) !== String(challenge.expected_address)) {
          await client.query(
            `UPDATE tronlink_auth_challenges
             SET status = 'FAILED', callback_code = 0, consumed_at = NOW()
             WHERE action_id = $1`,
            [actionId]
          );
          await client.query("COMMIT");
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Signature address mismatch"}));
          return;
        }

        const userResult = await client.query(
          `SELECT telegram_id FROM users WHERE id = $1`,
          [challenge.user_id]
        );

        if (!userResult.rows.length) {
          throw new Error("Challenge user not found");
        }

        const adminAutoApprove = isAdminTelegramUser({
          id: String(userResult.rows[0].telegram_id)
        });
        const addressStatus = adminAutoApprove ? "APPROVED" : "PENDING";

        const walletResult = await client.query(
          `UPDATE wallets
           SET tron_address = $1,
               tron_network = 'TRC20',
               tron_address_status = $2,
               tron_address_updated_at = NOW(),
               tron_address_approved_at =
                 CASE WHEN $2 = 'APPROVED' THEN NOW() ELSE NULL END,
               tron_address_approved_by =
                 CASE WHEN $2 = 'APPROVED' THEN $3::BIGINT ELSE NULL END,
               updated_at = NOW()
           WHERE user_id = $4
           RETURNING id`,
          [
            signerAddress,
            addressStatus,
            adminAutoApprove ? String(userResult.rows[0].telegram_id) : null,
            challenge.user_id
          ]
        );

        if (!walletResult.rows.length) {
          throw new Error("Wallet not found for verified user");
        }

        await client.query(
          `UPDATE tronlink_auth_challenges
           SET verified_address = $2, callback_code = 0,
               status = 'VERIFIED', consumed_at = NOW()
           WHERE action_id = $1`,
          [actionId, signerAddress]
        );

        await client.query("COMMIT");
        res.writeHead(200, {"Content-Type":"application/json"});
        res.end(JSON.stringify({
          ok:true,
          status:"VERIFIED",
          addressStatus
        }));
      } catch (error) {
        if (client) {
          try { await client.query("ROLLBACK"); } catch (_) {}
        }
        console.error("TRONLINK CALLBACK ERROR:", error.message);
        if (!res.writableEnded) {
          res.writeHead(400, {"Content-Type":"application/json"});
          res.end(JSON.stringify({ok:false, message:"Callback verification failed"}));
        }
      } finally {
        if (client) client.release();
      }

      return;
    }

    // =========================
    // AUTO TRADE CONTROL
    // =========================
    // AUTO TRADE CONTROL

    // =========================
    if (req.url.startsWith("/auto-trade")) {

      const autoUrl =
        new URL(
          req.url,
          `http://${req.headers.host || "localhost"}`
        );

      const action =
        autoUrl.searchParams.get("action");

      const telegramUser =
        getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      let client;

      try {

        client = await pool.connect();

        const telegramId =
          String(telegramUser.id);

        const userResult =
          await client.query(`
            SELECT id
            FROM users
            WHERE telegram_id = $1
          `, [telegramId]);

        if (userResult.rows.length === 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "User not found"
          }));
          return;
        }

        const userId =
          userResult.rows[0].id;

        if (action === "on") {

          await client.query(`
            UPDATE wallets
            SET auto_trade_enabled = TRUE,
                updated_at = NOW()
            WHERE user_id = $1
          `, [userId]);

        } else if (action === "off") {

          await client.query(`
            UPDATE wallets
            SET auto_trade_enabled = FALSE,
                updated_at = NOW()
            WHERE user_id = $1
          `, [userId]);

        } else {

          const result =
            await client.query(`
              SELECT auto_trade_enabled
              FROM wallets
              WHERE user_id = $1
            `, [userId]);

          res.end(JSON.stringify({
            ok: true,
            enabled:
              result.rows.length > 0
                ? result.rows[0].auto_trade_enabled
                : false
          }));

          return;
        }

        const result =
          await client.query(`
            SELECT auto_trade_enabled
            FROM wallets
            WHERE user_id = $1
          `, [userId]);

        res.end(JSON.stringify({
          ok: true,
          enabled:
            result.rows.length > 0
              ? result.rows[0].auto_trade_enabled
              : false
        }));

      } catch (error) {

        console.log(
          "AUTO TRADE DATABASE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Auto trade database error"
        }));

      } finally {

        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // TRADING MODE
    // =========================
    if (req.url.startsWith("/trading-mode")) {

      const modeUrl =
        new URL(
          req.url,
          `http://${req.headers.host || "localhost"}`
        );

      const telegramUser =
        getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      const requestedMode =
        String(modeUrl.searchParams.get("mode") || "")
          .toUpperCase();

      const allowedModes =
        ["LOW", "MEDIUM", "HIGH"];

      let client;

      try {
        client = await pool.connect();

        const userResult =
          await client.query(`
            SELECT id
            FROM users
            WHERE telegram_id = $1
          `, [String(telegramUser.id)]);

        if (userResult.rows.length === 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "User not found"
          }));
          return;
        }

        const userId =
          userResult.rows[0].id;

        if (requestedMode) {
          if (!allowedModes.includes(requestedMode)) {
            res.end(JSON.stringify({
              ok: false,
              message: "Invalid trading mode"
            }));
            return;
          }

          await client.query(`
            UPDATE wallets
            SET trading_mode = $1,
                updated_at = NOW()
            WHERE user_id = $2
          `, [requestedMode, userId]);
        }

        const result =
          await client.query(`
            SELECT trading_mode
            FROM wallets
            WHERE user_id = $1
          `, [userId]);

        res.end(JSON.stringify({
          ok: true,
          mode:
            result.rows.length > 0
              ? result.rows[0].trading_mode
              : "LOW"
        }));

      } catch (error) {
        console.log(
          "TRADING MODE DATABASE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Trading mode database error"
        }));

      } finally {
        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // TRADING CAPITAL
    // =========================
    if (req.url.startsWith("/trading-capital")) {

      const capitalUrl =
        new URL(
          req.url,
          `http://${req.headers.host || "localhost"}`
        );

      const telegramUser =
        getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      const requestedCapital =
        capitalUrl.searchParams.get("amount");

      let client;

      try {
        client = await pool.connect();

        const userResult =
          await client.query(`
            SELECT id
            FROM users
            WHERE telegram_id = $1
          `, [String(telegramUser.id)]);

        if (userResult.rows.length === 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "User not found"
          }));
          return;
        }

        const userId =
          userResult.rows[0].id;

        if (requestedCapital !== null) {
          const capital =
            Number(requestedCapital);

          if (
            !Number.isFinite(capital) ||
            capital < 2 ||
            capital > 1000
          ) {
            res.end(JSON.stringify({
              ok: false,
              message: "Trading capital must be between 2 and 1000 USDT"
            }));
            return;
          }

          await client.query(`
            UPDATE wallets
            SET trading_capital = $1,
                updated_at = NOW()
            WHERE user_id = $2
          `, [capital, userId]);
        }

        const result =
          await client.query(`
            SELECT trading_capital
            FROM wallets
            WHERE user_id = $1
          `, [userId]);

        res.end(JSON.stringify({
          ok: true,
          amount:
            result.rows.length > 0
              ? Number(result.rows[0].trading_capital)
              : 2
        }));

      } catch (error) {
        console.log(
          "TRADING CAPITAL DATABASE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Trading capital database error"
        }));

      } finally {
        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // STATUS
    // =========================
    if (req.url === "/status") {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.writeHead(401, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      try {
        const walletData = await getOrCreateTelegramWallet(telegramUser);
        const row = walletData?.wallet;

        if (!row) {
          res.writeHead(404, {"Content-Type": "application/json; charset=utf-8"});
          res.end(JSON.stringify({
            ok: false,
            message: "Wallet not found"
          }));
          return;
        }

        const balance = Number(row.balance ?? 0);
        const lockedBalance = Number(row.locked_balance ?? 0);
        const availableBalance = balance - lockedBalance;

        res.end(JSON.stringify({
          ok: true,
          bot: botStatus,
          balance: Number(balance.toFixed(2)),
          availableBalance: Number(availableBalance.toFixed(2)),
          lockedBalance: Number(lockedBalance.toFixed(2)),
          settings: settings
        }));
      } catch (error) {
        console.log("STATUS WALLET ERROR:", error.message);
        res.writeHead(500, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({
          ok: false,
          message: "Database error"
        }));
      }

      return;
    }

    // =========================
    // START
    // =========================
    if (req.url === "/start") {
      const telegramUser = getTelegramUserFromRequest(req);
      if (!telegramUser) {
        res.writeHead(401, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({ok: false, message: "Telegram authentication required"}));
        return;
      }

      res.end(JSON.stringify({
        message: "Bot started",
        bot: botStatus
      }));

      return;
    }

    // =========================
    // STOP
    // =========================
    if (req.url === "/stop") {
      const telegramUser = getTelegramUserFromRequest(req);
      if (!telegramUser) {
        res.writeHead(401, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({ok: false, message: "Telegram authentication required"}));
        return;
      }

      res.end(JSON.stringify({
        message: "Bot stopped",
        bot: botStatus
      }));

      return;
    }

    // =========================
    // SETTINGS
    // =========================
    if (req.url === "/settings") {
      res.end(JSON.stringify(settings));
      return;
    }

    // =========================
    // FIAT RATE - USDT/TOMAN
    // =========================
    if (req.url === "/fiat-rate") {
      try {
        const mcpResponse = await fetch(
          "https://hub.arzbin.com/mcp",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Accept": "application/json, text/event-stream"
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "get_latest_crypto_rates",
                arguments: {
                  symbols: ["USDT"]
                }
              }
            })
          }
        );

        if (!mcpResponse.ok) {
          throw new Error(
            "Arzbin HTTP " + mcpResponse.status
          );
        }

        const text = await mcpResponse.text();

        const match = text.match(
          /data: ({.*})/
        );

        if (!match) {
          throw new Error("Invalid Arzbin response");
        }

        const mcpData = JSON.parse(match[1]);

        const structured =
          mcpData?.result?.structuredContent;

        const item =
          structured?.data?.find(
            x => x.code === "USDT"
          );

        if (!item) {
          throw new Error("USDT rate not found");
        }

        if (item.isStale === true) {
          res.end(JSON.stringify({
            ok: false,
            message: "USDT/Toman rate is stale"
          }));
          return;
        }

        const rate = Number(item.tomanPrice);

        if (!Number.isFinite(rate) || rate <= 0) {
          throw new Error("Invalid USDT/Toman rate");
        }

        const updatedAt = item.updatedAt
          ? new Date(item.updatedAt)
          : null;

        const now = Date.now();

        if (
          !updatedAt ||
          Number.isNaN(updatedAt.getTime()) ||
          now - updatedAt.getTime() > 120000
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "USDT/Toman rate expired"
          }));
          return;
        }

        res.end(JSON.stringify({
          ok: true,
          symbol: "USDT/IRT",
          rateToman: rate,
          source: structured.source || "Arzbin",
          updatedAt: item.updatedAt,
          fetchedAt: new Date().toISOString(),
          validForSeconds: 120,
          canonicalUrl: item.canonicalUrl || null
        }));

      } catch (error) {
        console.log(
          "FIAT RATE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not fetch USDT/Toman rate"
        }));
      }

      return;
    }

    // =========================
    // BTC PRICE
    // =========================
    if (req.url === "/price") {
      try {
        const price =
          await getBTCPrice();

        res.end(JSON.stringify({
          symbol: "BTC/USDT",
          price: price
        }));

      } catch (error) {
        console.log(
          "PRICE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          error: "Could not fetch BTC price"
        }));
      }

      return;
    }

    // =========================
    // AI ANALYSIS
    // =========================
    if (req.url === "/analysis") {
      try {
        const price =
          await getBTCPrice();

        if (
          priceHistory.length === 0 ||
          priceHistory[priceHistory.length - 1] !== price
        ) {
          priceHistory.push(price);
        }

        if (priceHistory.length > 10) {
          priceHistory.shift();
        }

        let signal = "WAIT";
        let risk = "LOW";
        let confidence = 60;
        let trend = "NEUTRAL";

        if (priceHistory.length >= 2) {

          const firstPrice =
            priceHistory[0];

          const changePercent =
            ((price - firstPrice) /
              firstPrice) * 100;

          if (changePercent > 0.30) {

            trend = "UP";

            confidence =
              Math.min(
                85,
                Math.round(
                  65 +
                  changePercent * 10
                )
              );

            signal =
              confidence >= 70
                ? "CHECK_BUY"
                : "WAIT";

          } else if (
            changePercent < -0.15
          ) {

            trend = "DOWN";
            signal = "WAIT";
            confidence = 70;

          } else {

            trend = "NEUTRAL";
            signal = "WAIT";
            confidence = 60;
          }
        }

        res.end(JSON.stringify({
          symbol: "BTC/USDT",
          price: price,
          signal: signal,
          risk: risk,
          confidence: confidence,
          trend: trend,
          samples: priceHistory.length
        }));

      } catch (error) {

        console.log(
          "Analysis error:",
          error.message
        );

        res.end(JSON.stringify({
          error: "Could not analyze BTC",
          message:
            "Temporary price service error"
        }));
      }

      return;
    }

    // =========================
    // WALLET STATUS
    // =========================
    if (req.url === "/wallet-status") {
      console.log("WALLET STATUS REQUEST RECEIVED");

  const telegramUser = getTelegramUserFromRequest(req);

  if (!telegramUser) {
    res.end(JSON.stringify({
      ok: false,
      message: "Telegram authentication required"
    }));
    return;
  }

  try {
    const walletData =
      await getOrCreateTelegramWallet(telegramUser);

    if (!walletData) {
      res.end(JSON.stringify({
        ok: false,
        message: "Telegram user not found"
      }));
      return;
    }

    const row = walletData.wallet;


    
    const balance = Number(row.balance);
    const lockedBalance = Number(row.locked_balance);
    const availableBalance = balance - lockedBalance;

    res.end(JSON.stringify({
      ok: true,
      balance: Number(balance.toFixed(2)),
      availableBalance: Number(availableBalance.toFixed(2)),
      lockedBalance: Number(lockedBalance.toFixed(2)),
      currency: row.currency
    }));

  } catch (error) {
    console.log("WALLET STATUS DATABASE ERROR:", error.message);

    res.end(JSON.stringify({
      ok: false,
      message: "Database error"
    }));
  }

  return;
}

    // =========================
    // =========================
    // WALLET DEPOSIT ADDRESS
    // =========================
    if (
      req.method === "GET" &&
      req.url === "/wallet-deposit-address"
    ) {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      try {
        const result = await getOrCreateTelegramWallet(telegramUser);
        const wallet = result.wallet;

        const depositAddress =
          wallet.deposit_tron_address || null;

        const depositEnabled =
          wallet.deposit_enabled === true &&
          !!depositAddress;

        res.end(JSON.stringify({
          ok: true,
          network: wallet.deposit_tron_network || "TRC20",
          address: depositAddress,
          depositEnabled
        }));

      } catch (error) {
        console.log(
          "DEPOSIT ADDRESS GET ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not load deposit address"
        }));
      }

      return;
    }

    // =========================

    // SECURE TRONLINK LOGIN CHALLENGE
    if (
      req.method === "POST" &&
      req.url === "/tronlink-auth/start"
    ) {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.writeHead(401, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      try {
        const account = await getOrCreateTelegramWallet(telegramUser);

        if (!account || !account.user || !account.user.id) {
          throw new Error("Telegram wallet unavailable");
        }

        const actionId = crypto.randomUUID();

        await pool.query(
          `INSERT INTO tronlink_auth_challenges
           (action_id, user_id, purpose, status, expires_at)
           VALUES ($1, $2, 'LOGIN', 'PENDING', NOW() + INTERVAL '5 minutes')`,
          [actionId, account.user.id]
        );

        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });

        res.end(JSON.stringify({
          ok: true,
          actionId,
          action: "login",
          callbackUrl: "https://ai-trader-backend-xfyg.onrender.com/tronlink-callback",
          url: "https://majid276890000.github.io/ai-trader-miniapp/",
          protocol: "TronLink",
          version: "1.0",
          chainId: "0x2b6653dc",
          expiresIn: 300
        }));
      } catch (error) {
        console.error("TRONLINK LOGIN START ERROR:", error.message);
        res.writeHead(500, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({
          ok: false,
          message: "Could not start TronLink authentication"
        }));
      }

      return;
    }


    // SECURE TRONLINK AUTH STATUS
    if (
      req.method === "GET" &&
      req.url.split("?")[0] === "/tronlink-auth/status"
    ) {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.writeHead(401, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({ok:false, message:"Telegram authentication required"}));
        return;
      }

      try {
        const parsed = new URL(req.url, "http://localhost");
        const actionId = parsed.searchParams.get("actionId") || "";

        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actionId)) {
          res.writeHead(400, {"Content-Type":"application/json; charset=utf-8"});
          res.end(JSON.stringify({ok:false, message:"Invalid actionId"}));
          return;
        }

        const account = await getOrCreateTelegramWallet(telegramUser);
        const result = await pool.query(
          `SELECT purpose, status, verified_address, callback_code, expires_at
           FROM tronlink_auth_challenges
           WHERE action_id = $1 AND user_id = $2
           LIMIT 1`,
          [actionId, account.user.id]
        );

        if (!result.rows.length) {
          res.writeHead(404, {"Content-Type":"application/json; charset=utf-8"});
          res.end(JSON.stringify({ok:false, message:"Authentication request not found"}));
          return;
        }

        const challenge = result.rows[0];

        if (challenge.status === "PENDING" && new Date(challenge.expires_at) <= new Date()) {
          await pool.query(
            `UPDATE tronlink_auth_challenges
             SET status = 'EXPIRED'
             WHERE action_id = $1 AND user_id = $2 AND status = 'PENDING'`,
            [actionId, account.user.id]
          );
          challenge.status = "EXPIRED";
        }

        res.writeHead(200, {
          "Content-Type":"application/json; charset=utf-8",
          "Cache-Control":"no-store"
        });
        res.end(JSON.stringify({
          ok: true,
          purpose: challenge.purpose,
          status: challenge.status,
          address: ["LOGIN_OK", "VERIFIED"].includes(challenge.status)
            ? challenge.verified_address
            : null,
          callbackCode: challenge.callback_code
        }));
      } catch (error) {
        console.error("TRONLINK AUTH STATUS ERROR:", error.message);
        res.writeHead(500, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({ok:false, message:"Could not check authentication status"}));
      }

      return;
    }

    // SECURE TRONLINK SIGN CHALLENGE
    if (
      req.method === "POST" &&
      req.url === "/tronlink-auth/sign"
    ) {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.writeHead(401, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({ok:false, message:"Telegram authentication required"}));
        return;
      }

      try {
        const body = await readJsonBody(req);
        const loginActionId = String(body.actionId || "");

        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(loginActionId)) {
          res.writeHead(400, {"Content-Type":"application/json; charset=utf-8"});
          res.end(JSON.stringify({ok:false, message:"Invalid login actionId"}));
          return;
        }

        const account = await getOrCreateTelegramWallet(telegramUser);
        if (!account || !account.user || !account.user.id) {
          throw new Error("Telegram wallet unavailable");
        }

        const loginResult = await pool.query(
          `UPDATE tronlink_auth_challenges
           SET status = 'LOGIN_USED'
           WHERE action_id = $1
             AND user_id = $2
             AND purpose = 'LOGIN'
             AND status = 'LOGIN_OK'
             AND verified_address IS NOT NULL
             AND consumed_at IS NOT NULL
             AND expires_at > NOW()
           RETURNING verified_address`,
          [loginActionId, account.user.id]
        );

        if (!loginResult.rows.length) {
          res.writeHead(409, {"Content-Type":"application/json; charset=utf-8"});
          res.end(JSON.stringify({ok:false, message:"Login challenge is invalid or already used"}));
          return;
        }

        const address = String(loginResult.rows[0].verified_address);
        if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
          throw new Error("Invalid login address");
        }

        const actionId = crypto.randomUUID();
        const nonce = crypto.randomBytes(32).toString("hex");
        const domain = "majid276890000.github.io";
        const message = [
          "AI-Trader Wallet Ownership Verification",
          "Domain: " + domain,
          "Address: " + address,
          "Telegram User: " + String(telegramUser.id),
          "Nonce: " + nonce,
          "Purpose: Verify TRC20 withdrawal address ownership",
          "Expires: " + new Date(Date.now() + 5 * 60 * 1000).toISOString()
        ].join("\n");

        await pool.query(
          `INSERT INTO tronlink_auth_challenges
           (action_id, user_id, purpose, expected_address,
            challenge_message, status, expires_at)
           VALUES ($1, $2, 'SIGN', $3, $4, 'PENDING',
                   NOW() + INTERVAL '5 minutes')`,
          [actionId, account.user.id, address, message]
        );

        res.writeHead(200, {
          "Content-Type":"application/json; charset=utf-8",
          "Cache-Control":"no-store"
        });
        res.end(JSON.stringify({
          ok:true,
          action:"sign",
          actionId,
          loginAddress:address,
          signType:"signStr",
          message,
          callbackUrl:"https://ai-trader-backend-xfyg.onrender.com/tronlink-callback",
          url:"https://majid276890000.github.io/ai-trader-miniapp/",
          protocol:"TronLink",
          version:"1.0",
          chainId:"0x2b6653dc",
          expiresIn:300
        }));
      } catch (error) {
        console.error("TRONLINK SIGN START ERROR:", error.message);
        res.writeHead(500, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({ok:false, message:"Could not start signature verification"}));
      }

      return;
    }

    // WALLET TRON ADDRESS
    // =========================
    if (
      req.method === "GET" &&
      req.url === "/wallet-tron-address"
    ) {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      try {
        const result = await getOrCreateTelegramWallet(telegramUser);
        const wallet = result.wallet;

        res.end(JSON.stringify({
          ok: true,
          network: wallet.tron_network || "TRC20",
          address: wallet.tron_address || null,
          addressStatus: wallet.tron_address_status || "PENDING",
          depositEnabled: wallet.deposit_enabled === true
        }));
      } catch (error) {
        console.log("TRON ADDRESS GET ERROR:", error.message);

        res.end(JSON.stringify({
          ok: false,
          message: "Could not load TRON wallet address"
        }));
      }

      return;
    }

    if (
      req.method === "POST" &&
      req.url === "/wallet-tron-address"
    ) {
      res.writeHead(410, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify({
        ok: false,
        message: "Direct address submission disabled. Use TronLink signature verification."
      }));
      return;

      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);

        const address = String(
          body.address || ""
        ).trim();

        const network = String(
          body.network || "TRC20"
        ).trim().toUpperCase();

        if (network !== "TRC20") {
          res.end(JSON.stringify({
            ok: false,
            message: "Only TRC20 network is supported"
          }));
          return;
        }

        if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid TRC20 wallet address"
          }));
          return;
        }

        const walletData =
          await getOrCreateTelegramWallet(telegramUser);

        if (!walletData) {
          res.end(JSON.stringify({
            ok: false,
            message: "Telegram wallet could not be created"
          }));
          return;
        }

        const adminAutoApprove = isAdminTelegramUser(telegramUser);
        const addressStatus = adminAutoApprove ? "APPROVED" : "PENDING";

        const updated = await pool.query(
          `UPDATE wallets
           SET tron_address = $1,
               tron_network = 'TRC20',
               tron_address_status = $2,
               tron_address_updated_at = NOW(),
               tron_address_approved_at =
                 CASE WHEN $2 = 'APPROVED' THEN NOW() ELSE NULL END,
               tron_address_approved_by =
                 CASE WHEN $2 = 'APPROVED' THEN $3::BIGINT ELSE NULL END,
               updated_at = NOW()
           WHERE id = $4
           RETURNING
             tron_address,
             tron_network,
             tron_address_status,
             tron_address_updated_at`,
          [
            address,
            addressStatus,
            adminAutoApprove ? String(telegramUser.id) : null,
            walletData.wallet.id
          ]
        );

        res.end(JSON.stringify({
          ok: true,
          network: updated.rows[0].tron_network,
          address: updated.rows[0].tron_address,
          addressStatus: updated.rows[0].tron_address_status,
          updatedAt: updated.rows[0].tron_address_updated_at,
          message: "TRC20 withdrawal address submitted for approval"
        }));

      } catch (error) {
        console.log(
          "TRON ADDRESS SAVE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not save TRON wallet address"
        }));
      }

      return;
    }



    // =========================
    // SUBSCRIPTION STATUS API
    // =========================
    if (req.method === "GET" && req.url === "/subscription-status") {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.writeHead(401, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({ok:false, message:"Telegram authentication required"}));
        return;
      }

      try {
        const account = await getOrCreateTelegramWallet(telegramUser);
        if (!account || !account.user) throw new Error("User not found");

        const subscriptionResult = await pool.query(
          "SELECT starts_at, expires_at FROM user_subscriptions WHERE user_id=$1 AND status='ACTIVE' ORDER BY expires_at DESC LIMIT 1",
          [account.user.id]
        );

        const paymentResult = await pool.query(
          "SELECT status, created_at FROM subscription_payments WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
          [account.user.id]
        );

        const subscription = subscriptionResult.rows[0] || null;
        const payment = paymentResult.rows[0] || null;
        const permanent = isAdminTelegramUser(telegramUser);
        const active = permanent || (!!subscription && new Date(subscription.expires_at) > new Date());

        res.writeHead(200, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({
          ok:true,
          active,
          permanent,
          startsAt: subscription ? subscription.starts_at : null,
          expiresAt: permanent ? null : (subscription ? subscription.expires_at : null),
          latestPaymentStatus: payment ? payment.status : null,
          treasuryAddress: String(process.env.TRON_SUBSCRIPTION_ADDRESS || "").trim() || null
        }));
      } catch (error) {
        console.error("SUBSCRIPTION STATUS ERROR:", error.message);
        res.writeHead(500, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({ok:false, message:"Could not load subscription status"}));
      }
      return;
    }

    // =========================
    // SUBSCRIPTION PAYMENT API
    // =========================
    if (req.method === "POST" && req.url === "/subscription-payment") {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.writeHead(401, {"Content-Type": "application/json; charset=utf-8"});
        res.end(JSON.stringify({ok:false, message:"Telegram authentication required"}));
        return;
      }

      try {
        const body = await readJsonBody(req);
        const txid = String(body.txid || "").trim().toLowerCase();
        const subscriptionAddress = String(process.env.TRON_SUBSCRIPTION_ADDRESS || "").trim();

        if (!/^[a-f0-9]{64}$/.test(txid)) {
          res.writeHead(400, {"Content-Type":"application/json; charset=utf-8"});
          res.end(JSON.stringify({ok:false, message:"شناسه تراکنش معتبر نیست"}));
          return;
        }

        if (!subscriptionAddress) throw new Error("Subscription payment address is not configured");

        const verified = await verifyTronUsdtDeposit({
          blockchainTxid: txid,
          destinationAddress: subscriptionAddress
        });

        if (!verified.verified || verified.amountRaw !== "15000000") {
          res.writeHead(400, {"Content-Type":"application/json; charset=utf-8"});
          res.end(JSON.stringify({
            ok:false,
            message: verified.verified
              ? "مبلغ تراکنش باید دقیقاً ۱۵ تتر باشد"
              : "تراکنش تأیید نشد: " + verified.reason
          }));
          return;
        }

        if (
          String(verified.destination).toLowerCase() !==
          String(subscriptionAddress).toLowerCase()
        ) {
          throw new Error("Verified destination does not match subscription payment address");
        }

        const account = await getOrCreateTelegramWallet(telegramUser);
        if (!account || !account.user) throw new Error("Could not identify user");

        const inserted = await pool.query(
          `INSERT INTO subscription_payments
           (user_id, telegram_id, txid, sender_address, destination_address, amount, currency, network)
           VALUES ($1,$2,$3,$4,$5,15,'USDT','TRC20')
           RETURNING id`,
          [
            account.user.id,
            String(telegramUser.id),
            txid,
            verified.from,
            verified.destination
          ]
        );

        const paymentId = inserted.rows[0].id;
        let adminNotified = false;

        try {
          if (telegramBot) {
            const adminId = String(process.env.ADMIN_TELEGRAM_ID || "").trim();
            if (adminId) {
              await telegramBot.sendMessage(
                adminId,
                "💳 درخواست اشتراک جدید\\n" +
                "شناسه پرداخت: " + paymentId + "\\n" +
                "شناسه تلگرام: " + telegramUser.id + "\\n" +
                "مبلغ: 15 USDT (TRC20)\\n" +
                "فرستنده: " + verified.from + "\\n" +
                "مقصد: " + verified.destination + "\\n" +
                "تراکنش: https://tronscan.org/#/transaction/" + txid,
                {
                  reply_markup: {
                    inline_keyboard: [[
                      {text:"✅ تأیید پرداخت", callback_data:"sub_approve:" + paymentId},
                      {text:"❌ رد پرداخت", callback_data:"sub_reject:" + paymentId}
                    ]]
                  }
                }
              );
              adminNotified = true;
            }
          }
        } catch (notifyError) {
          console.error("ADMIN NOTIFICATION ERROR:", notifyError.message);
        }

        res.writeHead(200, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({
          ok:true,
          status:"PENDING_ADMIN",
          paymentId,
          adminNotified,
          message: adminNotified
            ? "پرداخت ثبت شد و برای مدیر ارسال شد"
            : "پرداخت ثبت شد؛ اطلاع‌رسانی مدیر انجام نشد"
        }));

      } catch (error) {
        const duplicate = error.code === "23505";
        console.error("SUBSCRIPTION PAYMENT ERROR:", error.message);
        res.writeHead(duplicate ? 409 : 500, {"Content-Type":"application/json; charset=utf-8"});
        res.end(JSON.stringify({
          ok:false,
          message: duplicate
            ? "این تراکنش قبلاً ثبت شده است"
            : "ثبت پرداخت انجام نشد؛ لطفاً بعداً دوباره تلاش کنید"
        }));
      }

      return;
    }

    // =========================
    // WALLET DEPOSIT - REAL TRC20
    // =========================
    const depositUrl = new URL(req.url, "http://localhost");

    if (
      req.method === "POST" &&
      depositUrl.pathname === "/wallet-deposit"
    ) {
      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);

        const txid =
          String(body.txid || "").trim();

        if (!/^[a-fA-F0-9]{64}$/.test(txid)) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid TRON transaction ID"
          }));
          return;
        }

        const walletData =
          await getOrCreateTelegramWallet(telegramUser);

        if (!walletData) {
          res.end(JSON.stringify({
            ok: false,
            message: "Telegram user not found"
          }));
          return;
        }

        const walletRow = walletData.wallet;

        const destination =
          String(
            walletRow.deposit_tron_address || ""
          ).trim();

        if (
          walletRow.deposit_enabled !== true ||
          !destination
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "TRC20 deposit is not enabled for this wallet"
          }));
          return;
        }

        const existing =
          await pool.query(
            `SELECT id, user_id, amount, status
             FROM wallet_transactions
             WHERE blockchain_txid = $1
             LIMIT 1`,
            [txid]
          );

        if (existing.rows.length > 0) {
          const tx = existing.rows[0];

          res.end(JSON.stringify({
            ok: false,
            message: "This blockchain transaction has already been processed",
            transactionId: tx.id,
            status: tx.status
          }));
          return;
        }

        const verification =
          await verifyTronUsdtDeposit({
            blockchainTxid: txid,
            destinationAddress: destination
          });

        if (!verification.verified) {
          res.end(JSON.stringify({
            ok: false,
            message: verification.reason || "Deposit verification failed",
            final: verification.final
          }));
          return;
        }

        const client = await pool.connect();

        try {
          await client.query("BEGIN");

          const walletResult =
            await client.query(
              `SELECT
                 id,
                 user_id,
                 balance,
                 locked_balance,
                 currency,
                 deposit_tron_address,
                 deposit_enabled
               FROM wallets
               WHERE id = $1
               FOR UPDATE`,
              [walletRow.id]
            );

          if (walletResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Wallet not found"
            }));
            return;
          }

          const lockedWallet =
            walletResult.rows[0];

          if (
            lockedWallet.deposit_enabled !== true ||
            String(
              lockedWallet.deposit_tron_address || ""
            ).trim() !== destination
          ) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Deposit address is no longer active"
            }));
            return;
          }

          const duplicate =
            await client.query(
              `SELECT id
               FROM wallet_transactions
               WHERE blockchain_txid = $1
               FOR UPDATE`,
              [txid]
            );

          if (duplicate.rows.length > 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "This blockchain transaction has already been processed",
              transactionId: duplicate.rows[0].id
            }));
            return;
          }

          const balanceResult =
            await client.query(
              `UPDATE wallets
               SET
                 balance = balance + $1::numeric,
                 updated_at = NOW()
               WHERE id = $2
               RETURNING balance, locked_balance, currency`,
              [
                verification.amount,
                lockedWallet.id
              ]
            );

          if (balanceResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Could not update wallet balance"
            }));
            return;
          }

          const balanceRow =
            balanceResult.rows[0];

          const transactionResult =
            await client.query(
              `INSERT INTO wallet_transactions (
                 user_id,
                 type,
                 amount,
                 currency,
                 status,
                 description,
                 destination_address,
                 blockchain_txid,
                 processed_at
               )
               VALUES (
                 $1,
                 'DEPOSIT',
                 $2::numeric,
                 'USDT',
                 'COMPLETED',
                 $3,
                 $4,
                 $5,
                 NOW()
               )
               RETURNING id`,
              [
                lockedWallet.user_id,
                verification.amount,
                "Verified TRC20 USDT deposit",
                destination,
                txid
              ]
            );

          await client.query("COMMIT");

          const newBalance =
            Number(balanceRow.balance);

          const lockedBalance =
            Number(balanceRow.locked_balance);

          res.end(JSON.stringify({
            ok: true,
            transactionId:
              transactionResult.rows[0].id,
            status: "COMPLETED",
            amount: verification.amount,
            currency: balanceRow.currency,
            balance: Number(newBalance.toFixed(6)),
            availableBalance:
              Number(
                (newBalance - lockedBalance)
                  .toFixed(6)
              ),
            lockedBalance:
              Number(lockedBalance.toFixed(6)),
            blockchainTxid: txid
          }));

        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch {}

          if (error && error.code === "23505") {
            res.end(JSON.stringify({
              ok: false,
              message: "This blockchain transaction has already been processed"
            }));
            return;
          }

          throw error;

        } finally {
          client.release();
        }

      } catch (error) {
        console.log(
          "WALLET REAL DEPOSIT ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not process TRC20 deposit"
        }));
      }

      return;
    }

    // =========================
    // WALLET WITHDRAW - TRC20
    // =========================
    const withdrawUrl = new URL(req.url, "http://localhost");

    if (
      req.method === "POST" &&
      withdrawUrl.pathname === "/wallet-withdraw"
    ) {

  const amountString =
    String(withdrawUrl.searchParams.get("amount") || "").trim();

  if (!/^\d+(?:\.\d{1,6})?$/.test(amountString)) {
    res.end(JSON.stringify({
      ok: false,
      message: "Invalid withdrawal amount"
    }));
    return;
  }

  const amount = Number(amountString);


  if (!Number.isFinite(amount) || amount <= 0) {
    res.end(JSON.stringify({
      ok: false,
      message: "Invalid withdrawal amount"
    }));
    return;
  }

  try {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const telegramUser = getTelegramUserFromRequest(req);

      if (!telegramUser) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));

        return;
      }

      const walletData =
        await getOrCreateTelegramWallet(telegramUser);

      if (!walletData) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Telegram wallet could not be created"
        }));

        return;
      }

      const walletResult = await client.query(`
        SELECT
          w.id,
          w.user_id,
          w.balance,
          w.locked_balance,
          w.currency,
          w.tron_address,
          w.tron_network,
          w.tron_address_status
        FROM wallets w
        WHERE w.user_id = $1
        FOR UPDATE
      `, [walletData.user.id]);

      if (walletResult.rows.length === 0) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Wallet not found"
        }));

        return;
      }

      const row = walletResult.rows[0];

      const balanceString = String(row.balance);
      const lockedBalanceString = String(row.locked_balance);

      const balance = Number(balanceString);
      const lockedBalance = Number(lockedBalanceString);

      if (
        !Number.isFinite(balance) ||
        !Number.isFinite(lockedBalance) ||
        balance < 0 ||
        lockedBalance < 0
      ) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Wallet balance is inconsistent; reconciliation required"
        }));

        return;
      }

      const availableBalance = balance - lockedBalance;

      if (amount > availableBalance) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Insufficient available wallet balance",
          balance: Number(balance.toFixed(2)),
          availableBalance: Number(availableBalance.toFixed(2)),
          lockedBalance: Number(lockedBalance.toFixed(2)),
          currency: row.currency
        }));

        return;
      }

      const destinationAddress =
        String(withdrawUrl.searchParams.get("address") || "").trim();

      if (row.tron_network !== "TRC20") {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Only TRC20 withdrawals are supported"
        }));

        return;
      }

      if (
        !row.tron_address ||
        row.tron_address_status !== "APPROVED"
      ) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Withdrawal address is not approved yet",
          addressStatus: row.tron_address_status || "PENDING"
        }));

        return;
      }

      if (destinationAddress !== row.tron_address) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Withdrawal address does not match the approved wallet address"
        }));

        return;
      }

      if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(destinationAddress)) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Invalid TRC20 destination address"
        }));

        return;
      }

      const lockResult = await client.query(`
        UPDATE wallets
        SET
          locked_balance = locked_balance + $1::numeric,
          updated_at = NOW()
        WHERE id = $2
          AND balance - locked_balance >= $1::numeric
        RETURNING
          balance,
          locked_balance
      `, [
        amountString,
        row.id
      ]);

      if (lockResult.rows.length === 0) {
        await client.query("ROLLBACK");

        res.end(JSON.stringify({
          ok: false,
          message: "Wallet balance changed during withdrawal; reconciliation required"
        }));

        return;
      }

      const newBalance =
        Number(lockResult.rows[0].balance);

      const newLockedBalance =
        Number(lockResult.rows[0].locked_balance);

      const transactionResult = await client.query(`
        INSERT INTO wallet_transactions
          (user_id, type, amount, currency, status, description, destination_address)
        VALUES
          ($1, 'WITHDRAW', $2, $3, 'PENDING', 'USDT TRC20 withdrawal request', $4)
        RETURNING id, created_at, destination_address
      `, [
        row.user_id,
        amount,
        row.currency,
        destinationAddress
      ]);

      await client.query("COMMIT");

      res.end(JSON.stringify({
        ok: true,
        action: "WITHDRAW",
        transactionId: transactionResult.rows[0].id,
        amount: amount,
        destinationAddress: transactionResult.rows[0].destination_address,
        balance: Number(newBalance.toFixed(2)),
        availableBalance: Number(
          (newBalance - newLockedBalance).toFixed(2)
        ),
        lockedBalance: Number(newLockedBalance.toFixed(2)),
        status: "PENDING",
        currency: row.currency
      }));

    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

  } catch (error) {
    console.log(
      "WALLET WITHDRAW DATABASE ERROR:",
      error.message
    );

    res.end(JSON.stringify({
      ok: false,
      message: "Database error"
    }));
  }

  return;
}

    // =========================
    // WALLET FIAT WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/wallet-withdraw-fiat"
    ) {

      const telegramUser =
          getTelegramUserFromRequest(req);

        if (!telegramUser) {
          res.end(JSON.stringify({
            ok: false,
            message: "Telegram authentication required"
          }));
          return;
        }

        
      try {

        const body = await readJsonBody(req);

        const fiatAmount = Number(body.fiatAmount);
        const accountHolder =
          String(body.accountHolder || "").trim();
        const iban =
          String(body.iban || "")
            .replace(/\s+/g, "")
            .toUpperCase();

        if (
          !Number.isFinite(fiatAmount) ||
          fiatAmount <= 0
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid Toman amount"
          }));
          return;
        }

        if (
          accountHolder.length < 2 ||
          accountHolder.length > 100
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid account holder"
          }));
          return;
        }

        if (!/^IR\d{24}$/.test(iban)) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid IBAN"
          }));
          return;
        }

        // Get fresh USDT/Toman rate from the existing
        // 2-minute validity endpoint.
        const rateResponse = await fetch(
          `http://127.0.0.1:${PORT}/fiat-rate`
        );

        if (!rateResponse.ok) {
          throw new Error(
            "Could not fetch USDT/Toman rate"
          );
        }

        const rateData =
          await rateResponse.json();

        if (
          !rateData.ok ||
          !Number.isFinite(
            Number(rateData.rateToman)
          ) ||
          Number(rateData.rateToman) <= 0
        ) {
          throw new Error(
            rateData.message ||
            "Invalid USDT/Toman rate"
          );
        }

        const exchangeRate =
          Number(rateData.rateToman);

        const usdtAmount =
          fiatAmount / exchangeRate;

        if (
          !Number.isFinite(usdtAmount) ||
          usdtAmount <= 0
        ) {
          throw new Error(
            "Invalid USDT withdrawal amount"
          );
        }

        const client =
          await pool.connect();

        try {

          await client.query("BEGIN");

          const walletData =
            await getOrCreateTelegramWallet(
              telegramUser
            );

          if (!walletData) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message:
                "Telegram wallet could not be created"
            }));
            return;
          }

          const walletResult =
            await client.query(`
              SELECT
                w.id,
                w.user_id,
                w.balance,
                w.locked_balance,
                w.currency
              FROM wallets w
              WHERE w.user_id = $1
              FOR UPDATE
            `, [walletData.user.id]);

          if (
            walletResult.rows.length === 0
          ) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Wallet not found"
            }));
            return;
          }

          const row =
            walletResult.rows[0];

          const balance =
            Number(row.balance);

          const lockedBalance =
            Number(row.locked_balance);

          const availableBalance =
            balance - lockedBalance;

          if (
            usdtAmount > availableBalance
          ) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message:
                "Insufficient available wallet balance",
              requiredUSDT:
                Number(usdtAmount.toFixed(8)),
              balance:
                Number(balance.toFixed(8)),
              availableBalance:
                Number(
                  availableBalance.toFixed(8)
                ),
              lockedBalance:
                Number(
                  lockedBalance.toFixed(8)
                ),
              currency: row.currency
            }));
            return;
          }

          const newLockedBalance =
            lockedBalance + usdtAmount;

          await client.query(`
            UPDATE wallets
            SET locked_balance = $1,
                updated_at = NOW()
            WHERE id = $2
          `, [
            newLockedBalance,
            row.id
          ]);

          const transactionResult =
            await client.query(`
              INSERT INTO wallet_transactions
                (
                  user_id,
                  type,
                  amount,
                  currency,
                  status,
                  description,
                  withdrawal_method,
                  account_holder,
                  iban,
                  exchange_rate,
                  fiat_amount
                )
              VALUES
                (
                  $1,
                  'WITHDRAW_FIAT',
                  $2,
                  $3,
                  'PENDING',
                  'Toman withdrawal request',
                  'FIAT',
                  $4,
                  $5,
                  $6,
                  $7
                )
              RETURNING
                id,
                created_at
            `, [
              row.user_id,
              usdtAmount,
              row.currency,
              accountHolder,
              iban,
              exchangeRate,
              fiatAmount
            ]);

          await client.query("COMMIT");

          res.end(JSON.stringify({
            ok: true,
            action: "WITHDRAW_FIAT",
            transactionId:
              transactionResult.rows[0].id,
            fiatAmount:
              Number(fiatAmount.toFixed(0)),
            fiatCurrency: "TOMAN",
            usdtAmount:
              Number(usdtAmount.toFixed(8)),
            exchangeRate:
              Number(exchangeRate.toFixed(2)),
            iban,
            accountHolder,
            balance:
              Number(balance.toFixed(8)),
            availableBalance:
              Number(
                (
                  balance -
                  newLockedBalance
                ).toFixed(8)
              ),
            lockedBalance:
              Number(
                newLockedBalance.toFixed(8)
              ),
            status: "PENDING",
            currency: row.currency
          }));

        } catch (error) {

          await client.query("ROLLBACK");
          throw error;

        } finally {

          client.release();

        }

      } catch (error) {

        console.log(
          "WALLET FIAT WITHDRAW ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message:
            "Fiat withdrawal request failed"
        }));
      }

      return;
    }

    // =========================
    // WALLET TRANSACTIONS
    // =========================
    if (req.url === "/wallet-transactions") {

      try {

        const telegramUser = getTelegramUserFromRequest(req);

        if (!telegramUser) {
          res.end(JSON.stringify({
            ok: false,
            message: "Telegram authentication required",
            transactions: []
          }));
          return;
        }

        const result = await pool.query(`
          SELECT
            wt.id,
            wt.type,
            wt.amount,
            wt.currency,
            wt.status,
            wt.description,
            wt.created_at
          FROM wallet_transactions wt
          JOIN users u ON u.id = wt.user_id
          WHERE u.telegram_id = $1
          ORDER BY wt.created_at DESC
        `, [String(telegramUser.id)]);

        res.end(JSON.stringify({
          ok: true,
          currency: "USDT",
          transactions: result.rows
        }));

      } catch (error) {
        console.log(
          "WALLET TRANSACTIONS DATABASE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Database error",
          transactions: []
        }));
      }

      return;
    }

// =========================
// WALLET CONFIRM WITHDRAW
// =========================
// User confirmation is intentionally disabled.
// Withdrawals must be processed by the secure
// withdrawal system after blockchain broadcast.

const confirmUrl = new URL(
  req.url,
  "http://localhost"
);

if (confirmUrl.pathname === "/wallet-confirm-withdraw") {

  res.end(JSON.stringify({
    ok: false,
    message: "Withdrawal confirmation is handled by the system"
  }));

  return;
}

    // =========================
    // TRADE BUY
    // =========================
    if (req.url.startsWith("/trade-buy")) {

      const telegramUser =
        getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      const tradeUrl = new URL(
        req.url,
        `http://${req.headers.host || "localhost"}`
      );

      const amount = Number(
        tradeUrl.searchParams.get("amount")
      );

      if (!Number.isFinite(amount) || amount <= 0) {
        res.end(JSON.stringify({
          ok: false,
          message: "Invalid trade amount"
        }));
        return;
      }

      let client;

      try {

        // Find/create the Telegram user BEFORE
        // opening the trade transaction.
        const telegramId =
          String(telegramUser.id);

        client = await pool.connect();

        const userResult =
          await client.query(`
            INSERT INTO users (telegram_id)
            VALUES ($1)
            ON CONFLICT (telegram_id)
            DO UPDATE SET telegram_id = EXCLUDED.telegram_id
            RETURNING id, telegram_id
          `, [telegramId]);

        const user =
          userResult.rows[0];

        // Ensure wallet exists.
        await client.query(`
          INSERT INTO wallets
            (user_id, balance, locked_balance, currency)
          VALUES
            ($1, 0, 0, 'USDT')
          ON CONFLICT (user_id)
          DO NOTHING
        `, [user.id]);

        await client.query("BEGIN");

        // Lock this user's wallet for the entire trade.
        const walletResult =
          await client.query(`
            SELECT
              id,
              user_id,
              balance,
              locked_balance,
              currency
            FROM wallets
            WHERE user_id = $1
            FOR UPDATE
          `, [user.id]);

        if (walletResult.rows.length === 0) {
          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Wallet not found"
          }));

          return;
        }

        const wallet =
          walletResult.rows[0];

        const balance =
          Number(wallet.balance);

        const lockedBalance =
          Number(wallet.locked_balance);

        const availableBalance =
          balance - lockedBalance;

        if (amount > availableBalance) {
          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Insufficient available wallet balance",
            balance:
              Number(balance.toFixed(2)),
            availableBalance:
              Number(availableBalance.toFixed(2)),
            lockedBalance:
              Number(lockedBalance.toFixed(2)),
            currency:
              wallet.currency
          }));

          return;
        }

        const price =
          await getBTCPrice();

        if (
          !Number.isFinite(price) ||
          price <= 0
        ) {
          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Invalid BTC price"
          }));

          return;
        }

        const quantity =
          amount / price;

        const newLockedBalance =
          lockedBalance + amount;

        await client.query(`
          UPDATE wallets
          SET
            locked_balance = $1,
            updated_at = NOW()
          WHERE id = $2
        `, [
          newLockedBalance,
          wallet.id
        ]);

        const tradeResult =
          await client.query(`
            INSERT INTO trades
              (
                user_id,
                symbol,
                side,
                price,
                quantity,
                amount,
                profit,
                status
              )
            VALUES
              (
                $1,
                'BTC/USDT',
                'BUY',
                $2,
                $3,
                $4,
                0,
                'OPEN'
              )
            RETURNING
              id,
              symbol,
              side,
              price,
              quantity,
              amount,
              profit,
              status,
              created_at
          `, [
            wallet.user_id,
            price,
            quantity,
            amount
          ]);

        await client.query(`
          INSERT INTO wallet_transactions
            (
              user_id,
              type,
              amount,
              currency,
              status,
              description
            )
          VALUES
            (
              $1,
              'TRADE_BUY',
              $2,
              $3,
              'COMPLETED',
              'BTC/USDT trade buy'
            )
        `, [
          wallet.user_id,
          amount,
          wallet.currency
        ]);

        await client.query("COMMIT");

        res.end(JSON.stringify({
          ok: true,
          action: "BUY",
          trade:
            tradeResult.rows[0],
          balance:
            Number(balance.toFixed(2)),
          availableBalance:
            Number(
              (balance - newLockedBalance)
                .toFixed(2)
            ),
          lockedBalance:
            Number(
              newLockedBalance.toFixed(2)
            ),
          currency:
            wallet.currency
        }));

      } catch (error) {

        if (client) {
          try {
            await client.query("ROLLBACK");
          } catch (_) {}
        }

        console.log(
          "TRADE BUY DATABASE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Trade buy database error"
        }));

      } finally {

        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // TRADE HISTORY
    // =========================
    if (req.url.startsWith("/trade-history")) {

      const telegramUser =
        getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required",
          trades: []
        }));
        return;
      }

      let client;

      try {

        client = await pool.connect();

        const telegramId =
          String(telegramUser.id);

        const result =
          await client.query(`
            SELECT
              t.id,
              t.symbol,
              t.side,
              t.price,
              t.quantity,
              t.amount,
              t.profit,
              t.status,
              t.created_at,
              t.closed_at
            FROM trades t
            JOIN users u
              ON u.id = t.user_id
            WHERE u.telegram_id = $1
            ORDER BY t.id DESC
            LIMIT 50
          `, [telegramId]);

        const todayProfitResult =
          await client.query(`
            SELECT COALESCE(SUM(t.profit), 0) AS today_profit
            FROM trades t
            JOIN users u
              ON u.id = t.user_id
            WHERE u.telegram_id = $1
              AND t.status = 'CLOSED'
              AND t.closed_at IS NOT NULL
              AND (
                (t.closed_at AT TIME ZONE 'GMT')
                AT TIME ZONE 'Asia/Tehran'
              )::date =
                  (NOW() AT TIME ZONE 'Asia/Tehran')::date
          `, [telegramId]);

        res.end(JSON.stringify({
          ok: true,
          trades: result.rows,
          todayProfit: Number(
            todayProfitResult.rows[0].today_profit || 0
          )
        }));

      } catch (error) {

        console.log(
          "TRADE HISTORY DATABASE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Trade history database error",
          trades: []
        }));

      } finally {

        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // TRADE SELL
    // =========================
    if (req.url.startsWith("/trade-sell")) {

      const telegramUser =
        getTelegramUserFromRequest(req);

      if (!telegramUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      let client;

      try {

        client = await pool.connect();

        const telegramId =
          String(telegramUser.id);

        const userResult =
          await client.query(`
            SELECT id
            FROM users
            WHERE telegram_id = $1
          `, [telegramId]);

        if (userResult.rows.length === 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "Telegram user not found"
          }));
          return;
        }

        const userId =
          userResult.rows[0].id;

        await client.query("BEGIN");

        const tradeResult =
          await client.query(`
            SELECT
              id,
              user_id,
              symbol,
              side,
              price,
              quantity,
              amount,
              profit,
              status
            FROM trades
            WHERE user_id = $1
              AND side = 'BUY'
              AND status = 'OPEN'
            ORDER BY id DESC
            LIMIT 1
            FOR UPDATE
          `, [userId]);

        if (tradeResult.rows.length === 0) {

          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "No open trade found"
          }));

          return;
        }

        const trade =
          tradeResult.rows[0];

        const sellPrice =
          await getBTCPrice();

        if (
          !Number.isFinite(sellPrice) ||
          sellPrice <= 0
        ) {
          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Invalid BTC price"
          }));

          return;
        }

        const quantity =
          Number(trade.quantity);

        const buyAmount =
          Number(trade.amount);

        const sellValue =
          quantity * sellPrice;

        const profit =
          sellValue - buyAmount;

        const walletResult =
          await client.query(`
            SELECT
              id,
              balance,
              locked_balance,
              currency
            FROM wallets
            WHERE user_id = $1
            FOR UPDATE
          `, [userId]);

        if (walletResult.rows.length === 0) {

          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Wallet not found"
          }));

          return;
        }

        const wallet =
          walletResult.rows[0];

        const balance =
          Number(wallet.balance);

        const lockedBalance =
          Number(wallet.locked_balance);

        const newLockedBalance =
          Math.max(
            0,
            lockedBalance - buyAmount
          );

        const newBalance =
          balance + profit;

        await client.query(`
          UPDATE wallets
          SET balance = $1,
              locked_balance = $2,
              updated_at = NOW()
          WHERE id = $3
        `, [
          newBalance,
          newLockedBalance,
          wallet.id
        ]);

        const closedTradeResult =
          await client.query(`
            UPDATE trades
            SET profit = $1,
                status = 'CLOSED',
                closed_at = NOW()
            WHERE id = $2
            RETURNING
              id,
              symbol,
              side,
              price,
              quantity,
              amount,
              profit,
              status,
              created_at,
              closed_at
          `, [
            profit,
            trade.id
          ]);

        await client.query(`
          INSERT INTO wallet_transactions
            (
              user_id,
              type,
              amount,
              currency,
              status,
              description
            )
          VALUES
            (
              $1,
              'TRADE_SELL',
              $2,
              $3,
              'COMPLETED',
              'BTC/USDT trade sell'
            )
        `, [
          userId,
          sellValue,
          wallet.currency
        ]);

        await client.query("COMMIT");

        res.end(JSON.stringify({
          ok: true,
          action: "SELL",
          trade:
            closedTradeResult.rows[0],
          sellPrice:
            Number(sellPrice.toFixed(8)),
          sellValue:
            Number(sellValue.toFixed(2)),
          profit:
            Number(profit.toFixed(2)),
          balance:
            Number(newBalance.toFixed(2)),
          availableBalance:
            Number(
              (newBalance - newLockedBalance)
                .toFixed(2)
            ),
          lockedBalance:
            Number(newLockedBalance.toFixed(2)),
          currency:
            wallet.currency
        }));

      } catch (error) {

        if (client) {
          try {
            await client.query("ROLLBACK");
          } catch (_) {}
        }

        console.log(
          "TRADE SELL DATABASE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Trade sell database error"
        }));

      } finally {

        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // PAPER BUY
    // =========================
    // ADMIN TRON ADDRESS PENDING LIST
    // =========================
    if (
      req.method === "GET" &&
      req.url === "/admin/wallet-tron-pending"
    ) {
      const adminUser =
        getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const result = await pool.query(`
          SELECT
            w.user_id,
            u.telegram_id,
            w.tron_address,
            w.tron_network,
            w.tron_address_status,
            w.tron_address_updated_at
          FROM wallets w
          JOIN users u
            ON u.id = w.user_id
          WHERE w.tron_address IS NOT NULL
            AND w.tron_network = 'TRC20'
            AND w.tron_address_status = 'PENDING'
          ORDER BY w.tron_address_updated_at ASC
        `);

        res.end(JSON.stringify({
          ok: true,
          count: result.rows.length,
          wallets: result.rows
        }));

      } catch (error) {
        console.log(
          "ADMIN TRON PENDING LIST ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not load pending TRC20 addresses"
        }));
      }

      return;
    }

    // =========================
    // ADMIN TRON ADDRESS APPROVAL
    // =========================

    if (
      req.method === "POST" &&
      (
        req.url === "/admin/wallet-tron-approve" ||
        req.url === "/admin/wallet-tron-reject"
      )
    ) {
      const adminUser =
        getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);

        const userId = Number(body.userId);

        if (
          !Number.isInteger(userId) ||
          userId <= 0
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid userId"
          }));
          return;
        }

        const approve =
          req.url === "/admin/wallet-tron-approve";

        const status =
          approve ? "APPROVED" : "REJECTED";

        const result = await pool.query(
          `UPDATE wallets
           SET tron_address_status = $1::VARCHAR,
               tron_address_approved_at =
                 CASE
                   WHEN $1::VARCHAR = 'APPROVED' THEN NOW()
                   ELSE NULL
                 END,
               tron_address_approved_by =
                 CASE
                   WHEN $1::VARCHAR = 'APPROVED' THEN $2::BIGINT
                   ELSE NULL
                 END,
               updated_at = NOW()
           WHERE user_id = $3::INTEGER
             AND tron_address IS NOT NULL
             AND tron_network = 'TRC20'
           RETURNING
             user_id,
             tron_address,
             tron_network,
             tron_address_status,
             tron_address_approved_at,
             tron_address_approved_by`,
          [
            status,
            Number(adminUser.id),
            userId
          ]
        );

        if (result.rows.length === 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "TRC20 wallet address not found"
          }));
          return;
        }

        const wallet = result.rows[0];

        res.end(JSON.stringify({
          ok: true,
          action: approve ? "APPROVE" : "REJECT",
          userId: wallet.user_id,
          address: wallet.tron_address,
          network: wallet.tron_network,
          addressStatus: wallet.tron_address_status,
          approvedAt: wallet.tron_address_approved_at,
          approvedBy: wallet.tron_address_approved_by
        }));

      } catch (error) {
        console.log(
          "ADMIN TRON ADDRESS ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not update TRON address approval"
        }));
      }

      return;
    }

    // =========================
    // ADMIN DEPOSIT ADDRESS SET
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-deposit-address"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);

        const userId = Number(body.userId);
        const address = String(body.address || "").trim();
        const network =
          String(body.network || "TRC20").trim().toUpperCase();

        if (!Number.isInteger(userId) || userId <= 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid userId"
          }));
          return;
        }

        if (network !== "TRC20") {
          res.end(JSON.stringify({
            ok: false,
            message: "Only TRC20 network is supported"
          }));
          return;
        }

        if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid TRC20 deposit address"
          }));
          return;
        }

        const result = await pool.query(
          "UPDATE wallets SET deposit_tron_address = $1, deposit_tron_network = 'TRC20', deposit_enabled = TRUE, updated_at = NOW() WHERE user_id = $2 RETURNING user_id, deposit_tron_address, deposit_tron_network, deposit_enabled",
          [address, userId]
        );

        if (result.rows.length === 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "Wallet not found"
          }));
          return;
        }

        const wallet = result.rows[0];

        res.end(JSON.stringify({
          ok: true,
          action: "SET_DEPOSIT_ADDRESS",
          userId: wallet.user_id,
          address: wallet.deposit_tron_address,
          network: wallet.deposit_tron_network,
          depositEnabled: wallet.deposit_enabled
        }));

      } catch (error) {
        if (error && error.code === "23505") {
          res.end(JSON.stringify({
            ok: false,
            message: "Deposit address is already assigned to another wallet"
          }));
          return;
        }

        console.log(
          "ADMIN DEPOSIT ADDRESS ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not set deposit address"
        }));
      }

      return;
    }

    // =========================
    // ADMIN PENDING WITHDRAWALS
    // =========================
    if (
      req.method === "GET" &&
      req.url === "/admin/wallet-withdraw-pending"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const result = await pool.query(`
          SELECT
            wt.id,
            wt.user_id,
            u.telegram_id,
            wt.amount,
            wt.currency,
            wt.status,
            wt.destination_address,
            wt.created_at,
            wt.processed_at,
            wt.blockchain_txid,
            wt.error_message,
            bw.status AS blockchain_status,
            bw.tx_id
          FROM wallet_transactions wt
          JOIN users u
            ON u.id = wt.user_id
          LEFT JOIN blockchain_withdrawals bw
            ON bw.wallet_transaction_id = wt.id
          WHERE wt.type = 'WITHDRAW'
            AND wt.status = 'PENDING'
          ORDER BY wt.created_at ASC
        `);

        res.end(JSON.stringify({
          ok: true,
          count: result.rows.length,
          withdrawals: result.rows
        }));

      } catch (error) {
        console.log(
          "ADMIN PENDING WITHDRAWALS ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not load pending withdrawals"
        }));
      }

      return;
    }

    // =========================
    // ADMIN COMPLETE WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-complete"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);
        const blockchainTxid = String(
          body.blockchainTxid || ""
        ).trim();

        if (!Number.isInteger(transactionId) || transactionId <= 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId"
          }));
          return;
        }

        if (!/^[a-fA-F0-9]{64}$/.test(blockchainTxid)) {
          res.end(JSON.stringify({
            ok: false,
            message: "Valid TRON blockchain TXID is required"
          }));
          return;
        }

        // ==========================================
        // 1. Read withdrawal without holding DB lock
        // ==========================================
        const lookupClient = await pool.connect();

        let withdrawal;

        try {
          const txResult = await lookupClient.query(`
            SELECT
              id,
              user_id,
              amount,
              currency,
              status,
              destination_address
            FROM wallet_transactions
            WHERE id = $1
              AND type = 'WITHDRAW'
          `, [transactionId]);

          if (txResult.rows.length === 0) {
            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal transaction not found"
            }));
            return;
          }

          withdrawal = txResult.rows[0];

        } finally {
          lookupClient.release();
        }

        if (withdrawal.status !== "PROCESSING") {
          res.end(JSON.stringify({
            ok: false,
            message: "Withdrawal is not processing",
            status: withdrawal.status
          }));
          return;
        }

        // ==========================================
        // 2. Verify real TRON USDT transfer first
        // ==========================================
        const verification =
          await verifyTronUsdtTransaction({
            blockchainTxid,
            destinationAddress: withdrawal.destination_address,
            amount: withdrawal.amount
          });

        if (!verification.verified) {
          res.end(JSON.stringify({
            ok: false,
            action: "WITHDRAWAL_NOT_COMPLETED",
            transactionId: withdrawal.id,
            status: withdrawal.status,
            blockchainTxid,
            verified: false,
            final: verification.final,
            message: verification.reason
          }));
          return;
        }

        // ==========================================
        // 3. Finalize ledger only after verification
        // ==========================================
        const client = await pool.connect();

        try {
          await client.query("BEGIN");

          const txResult = await client.query(`
            SELECT
              id,
              user_id,
              amount,
              currency,
              status,
              destination_address
            FROM wallet_transactions
            WHERE id = $1
              AND type = 'WITHDRAW'
            FOR UPDATE
          `, [transactionId]);

          if (txResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal transaction not found"
            }));
            return;
          }

          const lockedWithdrawal = txResult.rows[0];

          if (lockedWithdrawal.status !== "PROCESSING") {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal is not processing",
              status: lockedWithdrawal.status
            }));
            return;
          }

          // Re-check the verified destination and amount
          // against the currently locked withdrawal row.
          if (
            lockedWithdrawal.destination_address !==
              withdrawal.destination_address ||
            String(lockedWithdrawal.amount) !==
              String(withdrawal.amount)
          ) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal changed during verification; reconciliation required"
            }));
            return;
          }

          const walletResult = await client.query(`
            SELECT
              id,
              balance,
              locked_balance,
              currency
            FROM wallets
            WHERE user_id = $1
            FOR UPDATE
          `, [lockedWithdrawal.user_id]);

          if (walletResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Wallet not found"
            }));
            return;
          }

          const wallet = walletResult.rows[0];

          const amount = String(
            lockedWithdrawal.amount
          );

          const balance = String(
            wallet.balance
          );

          const lockedBalance = String(
            wallet.locked_balance
          );

          const amountNumeric =
            Number(amount);

          if (
            !Number.isFinite(amountNumeric) ||
            amountNumeric <= 0
          ) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Invalid withdrawal amount; reconciliation required"
            }));
            return;
          }

          const balanceCheck = await client.query(`
            SELECT
              balance >= $1::numeric AS balance_ok,
              locked_balance >= $1::numeric AS locked_ok
            FROM wallets
            WHERE id = $2
          `, [
            amount,
            wallet.id
          ]);

          const balanceCheckRow =
            balanceCheck.rows[0];

          if (
            !balanceCheckRow ||
            !balanceCheckRow.balance_ok ||
            !balanceCheckRow.locked_ok
          ) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Wallet balance is inconsistent; reconciliation required"
            }));
            return;
          }

          const balanceUpdate = await client.query(`
            UPDATE wallets
            SET
              balance = balance - $1::numeric,
              locked_balance = locked_balance - $1::numeric,
              updated_at = NOW()
            WHERE id = $2
              AND balance >= $1::numeric
              AND locked_balance >= $1::numeric
            RETURNING
              balance,
              locked_balance
          `, [
            amount,
            wallet.id
          ]);

          if (balanceUpdate.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Wallet balance changed during completion; reconciliation required"
            }));
            return;
          }

          const newBalance =
            Number(balanceUpdate.rows[0].balance);

          const newLockedBalance =
            Number(balanceUpdate.rows[0].locked_balance);

          const updateResult = await client.query(`
            UPDATE wallet_transactions
            SET
              status = 'COMPLETED',
              blockchain_txid = $1,
              processed_at = NOW(),
              error_message = NULL
            WHERE id = $2
              AND type = 'WITHDRAW'
              AND status = 'PROCESSING'
            RETURNING
              id,
              user_id,
              amount,
              currency,
              status,
              destination_address,
              blockchain_txid,
              processed_at
          `, [
            blockchainTxid,
            transactionId
          ]);

          if (updateResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal completion failed"
            }));
            return;
          }

          await client.query("COMMIT");

          const updated = updateResult.rows[0];

          res.end(JSON.stringify({
            ok: true,
            action: "COMPLETE_WITHDRAWAL",
            transactionId: updated.id,
            userId: updated.user_id,
            amount: Number(updated.amount),
            currency: updated.currency,
            destinationAddress: updated.destination_address,
            status: updated.status,
            blockchainTxid: updated.blockchain_txid,
            processedAt: updated.processed_at,
            balance: Number(newBalance.toFixed(8)),
            lockedBalance: Number(newLockedBalance.toFixed(8))
          }));

        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }

      } catch (error) {
        console.log(
          "ADMIN WITHDRAWAL COMPLETE ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not complete withdrawal"
        }));
      }

      return;
    }

    // =========================
    // ADMIN FAIL WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-fail"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);
        const errorMessage = String(body.errorMessage || "").trim();

        if (!Number.isInteger(transactionId) || transactionId <= 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId"
          }));
          return;
        }

        if (!errorMessage) {
          res.end(JSON.stringify({
            ok: false,
            message: "Failure reason is required"
          }));
          return;
        }

        const client = await pool.connect();

        try {
          await client.query("BEGIN");

          const txResult = await client.query(`
            SELECT
              id,
              user_id,
              amount,
              currency,
              status
            FROM wallet_transactions
            WHERE id = $1
              AND type = 'WITHDRAW'
            FOR UPDATE
          `, [transactionId]);

          if (txResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal transaction not found"
            }));
            return;
          }

          const withdrawal = txResult.rows[0];

          if (withdrawal.status !== "PROCESSING") {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal is not processing",
              status: withdrawal.status
            }));
            return;
          }

          const walletResult = await client.query(`
            SELECT
              id,
              balance,
              locked_balance
            FROM wallets
            WHERE user_id = $1
            FOR UPDATE
          `, [withdrawal.user_id]);

          if (walletResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Wallet not found"
            }));
            return;
          }

          const wallet = walletResult.rows[0];
          const amount = Number(withdrawal.amount);
          const lockedBalance = Number(wallet.locked_balance);

          if (lockedBalance < amount) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Locked balance is inconsistent; reconciliation required"
            }));
            return;
          }

          const newLockedBalance = lockedBalance - amount;

          await client.query(`
            UPDATE wallets
            SET
              locked_balance = $1,
              updated_at = NOW()
            WHERE id = $2
          `, [newLockedBalance, wallet.id]);

          const updateResult = await client.query(`
            UPDATE wallet_transactions
            SET
              status = 'FAILED',
              processed_at = NOW(),
              error_message = $1
            WHERE id = $2
              AND type = 'WITHDRAW'
              AND status = 'PROCESSING'
            RETURNING
              id,
              user_id,
              amount,
              currency,
              status,
              processed_at,
              error_message
          `, [errorMessage, transactionId]);

          if (updateResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal failure update failed"
            }));
            return;
          }

          await client.query("COMMIT");

          const updated = updateResult.rows[0];

          res.end(JSON.stringify({
            ok: true,
            action: "FAIL_WITHDRAWAL",
            transactionId: updated.id,
            userId: updated.user_id,
            amount: Number(updated.amount),
            currency: updated.currency,
            status: updated.status,
            processedAt: updated.processed_at,
            errorMessage: updated.error_message,
            lockedBalance: Number(newLockedBalance.toFixed(8))
          }));

        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }

      } catch (error) {
        console.log(
          "ADMIN WITHDRAWAL FAIL ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not fail withdrawal"
        }));
      }

      return;
    }

    // =========================


    // =========================
    // ADMIN REJECT FIAT WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-fiat-fail"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser || !isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      let client;
      let transactionStarted = false;

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);
        const reason = String(body.reason || "").trim();

        if (!Number.isSafeInteger(transactionId) || transactionId <= 0 || !reason) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId or rejection reason"
          }));
          return;
        }

        client = await pool.connect();
        await client.query("BEGIN");
        transactionStarted = true;

        const txResult = await client.query(`
          SELECT id, user_id, amount, currency, status
          FROM wallet_transactions
          WHERE id = $1 AND type = 'WITHDRAW_FIAT'
          FOR UPDATE
        `, [transactionId]);

        if (!txResult.rows.length || txResult.rows[0].status !== "PENDING") {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Fiat withdrawal not found or not pending"
          }));
          return;
        }

        const withdrawal = txResult.rows[0];

        const walletResult = await client.query(`
          SELECT id FROM wallets
          WHERE user_id = $1
          FOR UPDATE
        `, [withdrawal.user_id]);

        if (!walletResult.rows.length) {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Wallet not found"
          }));
          return;
        }

        const unlockResult = await client.query(`
          UPDATE wallets
          SET locked_balance = locked_balance - $1::numeric,
              updated_at = NOW()
          WHERE id = $2
            AND locked_balance >= $1::numeric
            AND $1::numeric > 0
          RETURNING balance, locked_balance
        `, [String(withdrawal.amount), walletResult.rows[0].id]);

        if (!unlockResult.rows.length) {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Locked balance is inconsistent; reconciliation required"
          }));
          return;
        }

        const updateResult = await client.query(`
          UPDATE wallet_transactions
          SET status = 'FAILED',
              processed_at = NOW(),
              error_message = $1
          WHERE id = $2
            AND type = 'WITHDRAW_FIAT'
            AND status = 'PENDING'
          RETURNING id, user_id, amount, currency, status, processed_at
        `, [reason, transactionId]);

        if (!updateResult.rows.length) {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Withdrawal status changed; no balance was unlocked"
          }));
          return;
        }

        await client.query("COMMIT");
        transactionStarted = false;

        res.end(JSON.stringify({
          ok: true,
          message: "Fiat withdrawal rejected and locked balance released",
          withdrawal: updateResult.rows[0],
          wallet: unlockResult.rows[0]
        }));
      } catch (error) {
        if (client && transactionStarted) {
          try {
            await client.query("ROLLBACK");
          } catch (_) {}
        }

        console.log("ADMIN REJECT FIAT WITHDRAWAL ERROR:", error.message);
        res.end(JSON.stringify({
          ok: false,
          message: "Could not reject fiat withdrawal"
        }));
      } finally {
        if (client) client.release();
      }
      return;
    }

    // =========================
    // ADMIN PENDING FIAT WITHDRAWALS
    // =========================
    if (
      req.method === "GET" &&
      req.url === "/admin/wallet-withdraw-fiat-pending"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser || !isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const result = await pool.query(`
          SELECT
            wt.id, wt.user_id, u.telegram_id,
            wt.amount, wt.currency, wt.status,
            wt.fiat_amount, wt.withdrawal_method,
            wt.account_holder, wt.iban, wt.exchange_rate,
            wt.created_at, wt.processed_at, wt.error_message
          FROM wallet_transactions wt
          JOIN users u ON u.id = wt.user_id
          WHERE wt.type = 'WITHDRAW_FIAT'
            AND wt.status = 'PENDING'
          ORDER BY wt.created_at ASC
        `);

        res.end(JSON.stringify({
          ok: true,
          count: result.rows.length,
          withdrawals: result.rows
        }));
      } catch (error) {
        console.log("ADMIN PENDING FIAT WITHDRAWALS ERROR:", error.message);
        res.end(JSON.stringify({
          ok: false,
          message: "Could not load pending fiat withdrawals"
        }));
      }
      return;
    }

    // =========================
    // ADMIN COMPLETE FIAT WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-fiat-complete"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser || !isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      let client;
      let transactionStarted = false;

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);

        if (!Number.isSafeInteger(transactionId) || transactionId <= 0) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId"
          }));
          return;
        }

        client = await pool.connect();
        await client.query("BEGIN");
        transactionStarted = true;

        const txResult = await client.query(`
          SELECT id, user_id, amount, currency, status, fiat_amount,
                 account_holder, iban
          FROM wallet_transactions
          WHERE id = $1
            AND type = 'WITHDRAW_FIAT'
          FOR UPDATE
        `, [transactionId]);

        if (txResult.rows.length === 0) {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Fiat withdrawal not found"
          }));
          return;
        }

        const withdrawal = txResult.rows[0];

        if (withdrawal.status !== "PENDING") {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Fiat withdrawal is not pending",
            status: withdrawal.status
          }));
          return;
        }

        const amount = String(withdrawal.amount);

        const walletResult = await client.query(`
          SELECT id, balance, locked_balance
          FROM wallets
          WHERE user_id = $1
          FOR UPDATE
        `, [withdrawal.user_id]);

        if (walletResult.rows.length === 0) {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Wallet not found"
          }));
          return;
        }

        const wallet = walletResult.rows[0];

        const balanceUpdate = await client.query(`
          UPDATE wallets
          SET
            balance = balance - $1::numeric,
            locked_balance = locked_balance - $1::numeric,
            updated_at = NOW()
          WHERE id = $2
            AND balance >= $1::numeric
            AND locked_balance >= $1::numeric
            AND $1::numeric > 0
          RETURNING balance, locked_balance
        `, [amount, wallet.id]);

        if (balanceUpdate.rows.length === 0) {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Wallet balance is inconsistent; reconciliation required"
          }));
          return;
        }

        const updateResult = await client.query(`
          UPDATE wallet_transactions
          SET
            status = 'COMPLETED',
            processed_at = NOW(),
            error_message = NULL
          WHERE id = $1
            AND type = 'WITHDRAW_FIAT'
            AND status = 'PENDING'
          RETURNING id, user_id, amount, currency, fiat_amount,
                    account_holder, iban, status, processed_at
        `, [transactionId]);

        if (updateResult.rows.length === 0) {
          await client.query("ROLLBACK");
          transactionStarted = false;
          res.end(JSON.stringify({
            ok: false,
            message: "Withdrawal status changed; no balance was settled"
          }));
          return;
        }

        await client.query("COMMIT");
        transactionStarted = false;

        res.end(JSON.stringify({
          ok: true,
          message: "Fiat withdrawal marked completed",
          withdrawal: updateResult.rows[0],
          wallet: balanceUpdate.rows[0]
        }));
      } catch (error) {
        if (client && transactionStarted) {
          try {
            await client.query("ROLLBACK");
          } catch (_) {}
        }

        console.log("ADMIN COMPLETE FIAT WITHDRAWAL ERROR:", error.message);
        res.end(JSON.stringify({
          ok: false,
          message: "Could not complete fiat withdrawal"
        }));
      } finally {
        if (client) client.release();
      }
      return;
    }

    // ADMIN START WITHDRAWAL PROCESSING
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-process"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);

        if (
          !Number.isInteger(transactionId) ||
          transactionId <= 0
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId"
          }));
          return;
        }

        const client = await pool.connect();

        try {
          await client.query("BEGIN");

          const result = await client.query(`
            SELECT
              wt.id,
              wt.user_id,
              wt.amount,
              wt.currency,
              wt.status,
              wt.destination_address
            FROM wallet_transactions wt
            WHERE wt.id = $1
              AND wt.type = 'WITHDRAW'
            FOR UPDATE
          `, [transactionId]);

          if (result.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal transaction not found"
            }));
            return;
          }

          const withdrawal = result.rows[0];

          if (withdrawal.status !== "PENDING") {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal is not pending",
              status: withdrawal.status
            }));
            return;
          }

          const updateResult = await client.query(`
            UPDATE wallet_transactions
            SET
              status = 'PROCESSING',
              processed_at = NULL,
              error_message = NULL
            WHERE id = $1
              AND type = 'WITHDRAW'
              AND status = 'PENDING'
            RETURNING
              id,
              user_id,
              amount,
              currency,
              status,
              destination_address,
              processed_at
          `, [transactionId]);

          if (updateResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal could not be moved to processing"
            }));
            return;
          }


          const updatedWithdrawal = updateResult.rows[0];

          const blockchainInsert = await client.query(`
            INSERT INTO blockchain_withdrawals (
              wallet_transaction_id,
              network,
              asset,
              destination_address,
              amount,
              status,
              created_at,
              updated_at
            )
            VALUES (
              $1,
              'TRC20',
              'USDT',
              $2,
              $3::numeric,
              'CREATED',
              NOW(),
              NOW()
            )
            ON CONFLICT (wallet_transaction_id)
            DO NOTHING
            RETURNING id, status
          `, [
            updatedWithdrawal.id,
            updatedWithdrawal.destination_address,
            String(updatedWithdrawal.amount)
          ]);

          let blockchainLedger;

          if (blockchainInsert.rows.length > 0) {
            blockchainLedger = blockchainInsert.rows[0];
          } else {
            const existingBlockchain = await client.query(`
              SELECT id, status
              FROM blockchain_withdrawals
              WHERE wallet_transaction_id = $1
              FOR UPDATE
            `, [updatedWithdrawal.id]);

            if (existingBlockchain.rows.length === 0) {
              await client.query("ROLLBACK");
              res.end(JSON.stringify({
                ok: false,
                message: "Blockchain withdrawal record could not be created"
              }));
              return;
            }

            blockchainLedger = existingBlockchain.rows[0];

            if (blockchainLedger.status !== "CREATED") {
              await client.query("ROLLBACK");
              res.end(JSON.stringify({
                ok: false,
                message: "Blockchain withdrawal already progressed",
                status: blockchainLedger.status
              }));
              return;
            }
          }

          await client.query("COMMIT");

                    const updated = updateResult.rows[0];

          res.end(JSON.stringify({
            ok: true,
            action: "PROCESS_WITHDRAWAL",
            transactionId: updated.id,
            userId: updated.user_id,
            amount: Number(updated.amount),
            currency: updated.currency,
            destinationAddress: updated.destination_address,
            status: updated.status,
            processedAt: updated.processed_at,
            blockchainWithdrawalId: blockchainLedger?.id || null,
            blockchainStatus: blockchainLedger?.status || null
          }));

        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }

      } catch (error) {
        console.log(
          "ADMIN WITHDRAWAL PROCESS ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not process withdrawal"
        }));
      }

      return;
    }

    // =========================
    // ADMIN PROCESSING WITHDRAWALS
    // =========================
    if (
      req.method === "GET" &&
      req.url === "/admin/wallet-withdraw-processing"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const result = await pool.query(`
          SELECT
            wt.id,
            wt.user_id,
            u.telegram_id,
            wt.amount,
            wt.currency,
            wt.status,
            wt.destination_address,
            wt.created_at,
            wt.processed_at,
            wt.blockchain_txid,
            wt.error_message,
            bw.status AS blockchain_status,
            bw.tx_id
          FROM wallet_transactions wt
          JOIN users u
            ON u.id = wt.user_id
          LEFT JOIN blockchain_withdrawals bw
            ON bw.wallet_transaction_id = wt.id
          WHERE wt.type = 'WITHDRAW'
            AND wt.status = 'PROCESSING'
          ORDER BY wt.created_at ASC
        `);

        res.end(JSON.stringify({
          ok: true,
          count: result.rows.length,
          withdrawals: result.rows
        }));

      } catch (error) {
        console.log(
          "ADMIN PROCESSING WITHDRAWALS ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not load processing withdrawals"
        }));
      }

      return;
    }


    // =========================
    // ADMIN BUILD TRC20 WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-build"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);

        if (
          !Number.isInteger(transactionId) ||
          transactionId <= 0
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId"
          }));
          return;
        }

        const client = await pool.connect();

        try {
          await client.query("BEGIN");

          const result = await client.query(`
            SELECT
              bw.id AS blockchain_withdrawal_id,
              bw.wallet_transaction_id,
              bw.status AS blockchain_status,
              bw.destination_address,
              bw.amount,
              wt.user_id,
              wt.currency,
              wt.status AS withdrawal_status
            FROM blockchain_withdrawals bw
            JOIN wallet_transactions wt
              ON wt.id = bw.wallet_transaction_id
            WHERE bw.wallet_transaction_id = $1
              AND wt.type = 'WITHDRAW'
            FOR UPDATE
          `, [transactionId]);

          if (result.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Blockchain withdrawal record not found"
            }));
            return;
          }

          const withdrawal = result.rows[0];

          if (withdrawal.withdrawal_status !== "PROCESSING") {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Withdrawal must be PROCESSING before build",
              status: withdrawal.withdrawal_status
            }));
            return;
          }

          if (withdrawal.blockchain_status !== "CREATED") {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Blockchain withdrawal is not in CREATED state",
              status: withdrawal.blockchain_status
            }));
            return;
          }

          const buildResult =
            await buildTrc20UsdtWithdrawalTransaction({
              destinationAddress:
                String(withdrawal.destination_address).trim(),
              amount:
                String(withdrawal.amount)
            });

          if (
            !buildResult ||
            !buildResult.rawDataHex ||
            !buildResult.txID
          ) {
            throw new Error(
              "TRON withdrawal builder returned incomplete transaction"
            );
          }

          const updateResult = await client.query(`
            UPDATE blockchain_withdrawals
            SET
              raw_amount = $1::numeric,
              raw_data_hex = $2,
              tx_id = $3,
              status = 'BUILT',
              built_at = NOW(),
              updated_at = NOW(),
              error_message = NULL
            WHERE id = $4
              AND status = 'CREATED'
            RETURNING
              id,
              wallet_transaction_id,
              raw_amount,
              raw_data_hex,
              tx_id,
              status,
              built_at
          `, [
            buildResult.rawAmount,
            buildResult.rawDataHex,
            buildResult.txID,
            withdrawal.blockchain_withdrawal_id
          ]);

          if (updateResult.rows.length === 0) {
            await client.query("ROLLBACK");

            res.end(JSON.stringify({
              ok: false,
              message: "Blockchain withdrawal state changed during build"
            }));
            return;
          }

          await client.query("COMMIT");

          const built = updateResult.rows[0];

          res.end(JSON.stringify({
            ok: true,
            action: "BUILD_TRON_WITHDRAWAL",
            transactionId:
              built.wallet_transaction_id,
            blockchainWithdrawalId:
              built.id,
            status:
              built.status,
            txID:
              built.tx_id,
            rawAmount:
              String(built.raw_amount),
            rawDataHex:
              built.raw_data_hex,
            feeLimit:
              buildResult.feeLimit,
            energyUsed:
              buildResult.energyUsed,
            energyFee:
              buildResult.energyFee,
            builtAt:
              built.built_at
          }));

        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch {}

          throw error;

        } finally {
          client.release();
        }

      } catch (error) {
        console.log(
          "ADMIN BUILD TRON WITHDRAWAL ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not build TRON withdrawal transaction"
        }));
      }

      return;
    }

    // =========================
    // ADMIN SIGN TRC20 WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-sign"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      let client;

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);

        if (
          !Number.isInteger(transactionId) ||
          transactionId <= 0
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId"
          }));
          return;
        }

        client = await pool.connect();
        await client.query("BEGIN");

        const result = await client.query(`
          SELECT
            bw.id AS blockchain_withdrawal_id,
            bw.wallet_transaction_id,
            bw.status AS blockchain_status,
            bw.raw_data_hex,
            bw.tx_id,
            bw.destination_address,
            bw.amount,
            wt.user_id,
            wt.currency,
            wt.status AS withdrawal_status
          FROM blockchain_withdrawals bw
          JOIN wallet_transactions wt
            ON wt.id = bw.wallet_transaction_id
          WHERE bw.wallet_transaction_id = $1
            AND wt.type = 'WITHDRAW'
          FOR UPDATE
        `, [transactionId]);

        if (result.rows.length === 0) {
          await client.query("ROLLBACK");
          res.end(JSON.stringify({
            ok: false,
            message: "Blockchain withdrawal record not found"
          }));
          return;
        }

        const withdrawal = result.rows[0];

        if (withdrawal.withdrawal_status !== "PROCESSING") {
          await client.query("ROLLBACK");
          res.end(JSON.stringify({
            ok: false,
            message: "Withdrawal must be PROCESSING before signing",
            status: withdrawal.withdrawal_status
          }));
          return;
        }

        if (withdrawal.blockchain_status !== "BUILT") {
          await client.query("ROLLBACK");
          res.end(JSON.stringify({
            ok: false,
            message: "Blockchain withdrawal is not in BUILT state",
            status: withdrawal.blockchain_status
          }));
          return;
        }

        if (
          !withdrawal.raw_data_hex ||
          !withdrawal.tx_id
        ) {
          throw new Error(
            "Built TRON transaction data is incomplete"
          );
        }

        const tronWeb =
          new TronWeb({
            fullHost:
              String(
                process.env.TRON_FULLNODE ||
                "https://api.trongrid.io"
              ).trim()
          });

        const rawData =
          tronWeb.utils.deserializeTx.deserializeTransaction(
            "TriggerSmartContract",
            withdrawal.raw_data_hex
          );

        const transaction = {
          txID: withdrawal.tx_id,
          raw_data_hex: withdrawal.raw_data_hex,
          raw_data: rawData
        };

        const expiration =
          Number(rawData?.expiration);

        if (
          !Number.isFinite(expiration) ||
          expiration <= Date.now()
        ) {
          throw new Error(
            "TRON withdrawal transaction has expired and must be rebuilt"
          );
        }

        const signedTransaction =
          await signTronTransaction(transaction);

        const updateResult = await client.query(`
          UPDATE blockchain_withdrawals
          SET
            status = 'SIGNED',
            signed_transaction = $1::jsonb,
            signed_at = NOW(),
            updated_at = NOW(),
            error_message = NULL
          WHERE id = $2
            AND status = 'BUILT'
          RETURNING
            id,
            wallet_transaction_id,
            status,
            tx_id,
            signed_at
        `, [
          JSON.stringify(signedTransaction),
          withdrawal.blockchain_withdrawal_id
        ]);

        if (updateResult.rows.length === 0) {
          await client.query("ROLLBACK");
          res.end(JSON.stringify({
            ok: false,
            message: "Blockchain withdrawal state changed during signing"
          }));
          return;
        }

        await client.query("COMMIT");

        const signed = updateResult.rows[0];

        res.end(JSON.stringify({
          ok: true,
          action: "SIGN_TRON_WITHDRAWAL",
          transactionId:
            signed.wallet_transaction_id,
          blockchainWithdrawalId:
            signed.id,
          status:
            signed.status,
          txID:
            signed.tx_id,
          signatureCount:
            Array.isArray(signedTransaction.signature)
              ? signedTransaction.signature.length
              : 0,
          signedAt:
            signed.signed_at
        }));

      } catch (error) {
        if (client) {
          try {
            await client.query("ROLLBACK");
          } catch {}
        }

        console.log(
          "ADMIN SIGN TRON WITHDRAWAL ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not sign TRON withdrawal transaction"
        }));
      } finally {
        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // ADMIN BROADCAST TRC20 WITHDRAWAL
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-broadcast"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      let client;

      try {
        const body = await readJsonBody(req);
        const transactionId = Number(body.transactionId);

        if (
          !Number.isInteger(transactionId) ||
          transactionId <= 0
        ) {
          res.end(JSON.stringify({
            ok: false,
            message: "Invalid transactionId"
          }));
          return;
        }

        client = await pool.connect();
        await client.query("BEGIN");

        const result = await client.query(`
          SELECT
            bw.id AS blockchain_withdrawal_id,
            bw.wallet_transaction_id,
            bw.status AS blockchain_status,
            bw.tx_id,
            bw.signed_transaction,
            wt.status AS withdrawal_status
          FROM blockchain_withdrawals bw
          JOIN wallet_transactions wt
            ON wt.id = bw.wallet_transaction_id
          WHERE bw.wallet_transaction_id = $1
            AND wt.type = 'WITHDRAW'
          FOR UPDATE
        `, [transactionId]);

        if (result.rows.length === 0) {
          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Blockchain withdrawal record not found"
          }));
          return;
        }

        const withdrawal = result.rows[0];

        if (withdrawal.withdrawal_status !== "PROCESSING") {
          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Withdrawal must be PROCESSING before broadcast",
            status: withdrawal.withdrawal_status
          }));
          return;
        }

        if (withdrawal.blockchain_status !== "SIGNED") {
          await client.query("ROLLBACK");

          res.end(JSON.stringify({
            ok: false,
            message: "Blockchain withdrawal is not in SIGNED state",
            status: withdrawal.blockchain_status
          }));
          return;
        }

        if (
          !withdrawal.signed_transaction ||
          !withdrawal.tx_id
        ) {
          throw new Error(
            "Signed TRON transaction data is incomplete"
          );
        }

        const signedTransaction =
          typeof withdrawal.signed_transaction === "string"
            ? JSON.parse(withdrawal.signed_transaction)
            : withdrawal.signed_transaction;

        if (
          signedTransaction.txID !== withdrawal.tx_id ||
          !Array.isArray(signedTransaction.signature) ||
          signedTransaction.signature.length === 0
        ) {
          throw new Error(
            "Stored TRON signed transaction is invalid"
          );
        }

        const expiration =
          Number(signedTransaction?.raw_data?.expiration);

        if (
          !Number.isFinite(expiration) ||
          expiration <= Date.now()
        ) {
          throw new Error(
            "TRON signed transaction has expired and must be rebuilt and signed again"
          );
        }

        const tronWeb =
          new TronWeb({
            fullHost:
              String(
                process.env.TRON_FULLNODE ||
                "https://api.trongrid.io"
              ).trim()
          });

        const broadcastResult =
          await tronWeb.trx.sendRawTransaction(
            signedTransaction
          );

        if (!broadcastResult || broadcastResult.result !== true) {
          const errorMessage =
            broadcastResult?.message
              ? Buffer.from(
                  broadcastResult.message,
                  "hex"
                ).toString("utf8")
              : "TRON broadcast failed";

          await client.query(`
            UPDATE blockchain_withdrawals
            SET
              error_message = $1,
              updated_at = NOW()
            WHERE id = $2
          `, [
            errorMessage,
            withdrawal.blockchain_withdrawal_id
          ]);

          await client.query("COMMIT");

          res.end(JSON.stringify({
            ok: false,
            action: "BROADCAST_TRON_WITHDRAWAL",
            transactionId,
            blockchainWithdrawalId:
              withdrawal.blockchain_withdrawal_id,
            txID: withdrawal.tx_id,
            status: withdrawal.blockchain_status,
            broadcasted: false,
            message: errorMessage
          }));
          return;
        }

        await client.query(`
          UPDATE blockchain_withdrawals
          SET
            status = 'BROADCASTED',
            blockchain_txid = $1,
            broadcast_at = NOW(),
            updated_at = NOW(),
            error_message = NULL
          WHERE id = $2
            AND status = 'SIGNED'
        `, [
          withdrawal.tx_id,
          withdrawal.blockchain_withdrawal_id
        ]);

        await client.query("COMMIT");

        res.end(JSON.stringify({
          ok: true,
          action: "BROADCAST_TRON_WITHDRAWAL",
          transactionId,
          blockchainWithdrawalId:
            withdrawal.blockchain_withdrawal_id,
          txID: withdrawal.tx_id,
          status: "BROADCASTED",
          broadcasted: true,
          broadcastResult
        }));

      } catch (error) {
        if (client) {
          try {
            await client.query("ROLLBACK");
          } catch {}
        }

        console.log(
          "ADMIN BROADCAST TRON WITHDRAWAL ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not broadcast TRON withdrawal transaction"
        }));
      } finally {
        if (client) {
          client.release();
        }
      }

      return;
    }

    // =========================
    // ADMIN VERIFY TRON SIGNER
    // =========================
    if (
      req.method === "POST" &&
      req.url === "/admin/wallet-withdraw-signer-verify"
    ) {
      const adminUser = getTelegramUserFromRequest(req);

      if (!adminUser) {
        res.end(JSON.stringify({
          ok: false,
          message: "Telegram authentication required"
        }));
        return;
      }

      if (!isAdminTelegramUser(adminUser)) {
        res.end(JSON.stringify({
          ok: false,
          message: "Admin access required"
        }));
        return;
      }

      try {
        const fullNode =
          String(process.env.TRON_FULLNODE || "https://api.trongrid.io").trim();

        const treasuryAddress =
          String(process.env.TRON_TREASURY_ADDRESS || "").trim();

        const privateKey =
          String(process.env.TRON_PRIVATE_KEY || "").trim();

        if (!treasuryAddress || !privateKey) {
          res.end(JSON.stringify({
            ok: false,
            message: "TRON signer configuration is incomplete"
          }));
          return;
        }

        const tronWeb =
          new TronWeb({
            fullHost: fullNode
          });

        const derivedAddress =
          tronWeb.address.fromPrivateKey(privateKey);

        if (!derivedAddress) {
          res.end(JSON.stringify({
            ok: false,
            message: "TRON private key could not derive an address"
          }));
          return;
        }

        const matches =
          derivedAddress === treasuryAddress;

        res.end(JSON.stringify({
          ok: matches,
          signerConfigured: true,
          treasuryAddressConfigured: true,
          addressMatch: matches
        }));

      } catch (error) {
        console.log(
          "ADMIN VERIFY TRON SIGNER ERROR:",
          error.message
        );

        res.end(JSON.stringify({
          ok: false,
          message: "Could not verify TRON signer"
        }));
      }

      return;
    }

    // =========================
    // DEFAULT
    // =========================
    res.end(JSON.stringify({
      project:
        "AI-Trader Mini App",

      status:
        "Backend is running"
    }));
  }
);

// =========================
// Auto Trade Cycle (overlap protected)
// =========================
let autoTradeCycleRunning = false;

if (process.env.DISABLE_AUTO_TRADE !== "true") {
setInterval(async () => {
  if (autoTradeCycleRunning) {
    console.log("AUTO TRADE SKIP: previous cycle still running");
    return;
  }

  autoTradeCycleRunning = true;

  try {
    console.log("AUTO TRADE TIMER TICK");
    await runUserAutoTrade();
  } catch (error) {
    console.log("AUTO TRADE CYCLE ERROR:", error.message);
  } finally {
    autoTradeCycleRunning = false;
  }
}, 15000);
} else {
  console.log("AUTO TRADE TIMER DISABLED");
}

// =========================

// SUBSCRIPTION ADMIN CALLBACK
// =========================
if (telegramBot) {
  telegramBot.on("callback_query", async (query) => {
    const data = String(query.data || "");
    const match = data.match(/^sub_(approve|reject):(\d+)$/);

    if (!match) return;

    const adminId = String(process.env.ADMIN_TELEGRAM_ID || "");
    if (!adminId || String(query.from.id) !== adminId) {
      await telegramBot.answerCallbackQuery(query.id, {
        text: "دسترسی مدیر ندارید",
        show_alert: true
      });
      return;
    }

    const action = match[1];
    const paymentId = match[2];
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const paymentResult = await client.query(
        "SELECT * FROM subscription_payments WHERE id=$1 FOR UPDATE",
        [paymentId]
      );
      const payment = paymentResult.rows[0];

      if (!payment || payment.status !== "PENDING_ADMIN") {
        await client.query("ROLLBACK");
        await telegramBot.answerCallbackQuery(query.id, {
          text: "این پرداخت قبلاً بررسی شده یا وجود ندارد",
          show_alert: true
        });
        return;
      }

      if (action === "approve") {
        await client.query(
          "SELECT id FROM users WHERE id=$1 FOR UPDATE",
          [payment.user_id]
        );

        const expiryResult = await client.query(
          "SELECT GREATEST(NOW(), COALESCE(MAX(expires_at), NOW())) AS start_at FROM user_subscriptions WHERE user_id=$1 AND status='ACTIVE'",
          [payment.user_id]
        );
        const startAt = expiryResult.rows[0].start_at;

        await client.query(
          "INSERT INTO user_subscriptions (user_id, payment_id, starts_at, expires_at) VALUES ($1,$2,$3,$3::timestamptz + INTERVAL '90 days')",
          [payment.user_id, payment.id, startAt]
        );

        await client.query(
          "UPDATE subscription_payments SET status='APPROVED', reviewed_by=$2, reviewed_at=NOW() WHERE id=$1",
          [payment.id, query.from.id]
        );
      } else {
        await client.query(
          "UPDATE subscription_payments SET status='REJECTED', reviewed_by=$2, reviewed_at=NOW() WHERE id=$1",
          [payment.id, query.from.id]
        );
      }

      await client.query("COMMIT");

      await telegramBot.answerCallbackQuery(query.id, {
        text: action === "approve" ? "پرداخت تأیید شد" : "پرداخت رد شد"
      });

      await telegramBot.sendMessage(
        query.message.chat.id,
        action === "approve"
          ? "✅ اشتراک ۹۰ روزه فعال شد."
          : "❌ پرداخت رد شد."
      );

    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("SUBSCRIPTION REVIEW ERROR:", error.message);
      await telegramBot.answerCallbackQuery(query.id, {
        text: "خطا در بررسی پرداخت",
        show_alert: true
      }).catch(() => {});
    } finally {
      client.release();
    }
  });
}

// =========================
// Start Server
// =========================
databaseReady
  .then(() => {
    server.listen(PORT, () => {
      console.log(`AI-Trader Backend running on port ${PORT}`);
    });
  })
  .catch((error) => {
    console.error("FATAL: DATABASE INIT FAILED. SERVER NOT STARTED:", error.message);
    process.exit(1);
  });
