const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const express = require("express");
const { Pool } = require("pg");

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT) || 10000;
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
const APP_BASE_URL = (
  process.env.APP_BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  ""
).trim().replace(/\/+$/, "");

const ENCRYPTION_KEY = (process.env.BOT_TOKEN_ENCRYPTION_KEY || "").trim();
const HAS_ENCRYPTION_KEY = /^[a-fA-F0-9]{64}$/.test(ENCRYPTION_KEY);

if (!DATABASE_URL) {
  console.error("FATAL: DATABASE_URL is missing.");
  process.exit(1);
}

if (ENCRYPTION_KEY && !HAS_ENCRYPTION_KEY) {
  console.error("FATAL: BOT_TOKEN_ENCRYPTION_KEY must contain 64 hexadecimal characters.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL !== "false" ? { rejectUnauthorized: false } : false,
});

app.use(express.json({ limit: "30kb" }));

const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

const PACKAGES = [
  "BASIC - 30GB DATA / MONTH (UGX 1,750)",
  "STANDARD - 60GB DATA / MONTH (UGX 3,500)",
  "PREMIUM - 120GB DATA / MONTH (UGX 6,000)",
  "ULTRA - 250GB DATA / MONTH (UGX 10,000)",
  "BUSINESS - 500GB DATA / MONTH (UGX 18,000)",
  "UNLIMITED - Unlimited DATA (UGX 30,000)",
];

const ALLOWED_STEPS = new Set([
  "phone_and_pin",
  "paste_verification_message",
  "resend_verification_message",
  "confirmation",
  "otp",
  "resend_otp",
]);

function encrypt(value) {
  if (!HAS_ENCRYPTION_KEY) return value;
  const key = Buffer.from(ENCRYPTION_KEY, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(String(value), "utf8"),
    cipher.final(),
  ]);
  return [
    iv.toString("hex"),
    cipher.getAuthTag().toString("hex"),
    encrypted.toString("hex"),
  ].join(":");
}

function decrypt(value) {
  if (!value) return "";
  const parts = String(value).split(":");
  if (parts.length !== 3 || !HAS_ENCRYPTION_KEY) {
    return String(value);
  }
  const [ivHex, tagHex, dataHex] = parts;
  const key = Buffer.from(ENCRYPTION_KEY, "hex");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(ivHex, "hex")
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

function hashSecret(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function safeEqual(a, b) {
  const first = Buffer.from(String(a || ""));
  const second = Buffer.from(String(b || ""));
  return first.length === second.length && crypto.timingSafeEqual(first, second);
}

function getBaseUrl(req) {
  if (APP_BASE_URL) {
    return APP_BASE_URL;
  }
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.get("host");
  return `${proto}://${host}`;
}

function normalizePromoterId(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
}

function formatUgPhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("256")) digits = digits.slice(3);
  if (digits.startsWith("0")) digits = digits.slice(1);
  return digits ? `+256${digits}` : "";
}

function extractCodeFromMessage(text) {
  const raw = String(text || "");
  const codeMatch = raw.match(/\b(\d{4,8})\b/);
  return codeMatch ? codeMatch[1] : raw.slice(0, 180);
}

async function tableHasColumn(tableName, columnName) {
  const { rows } = await pool.query(
    `SELECT 1
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = $1
       AND column_name = $2`,
    [tableName, columnName]
  );
  return rows.length > 0;
}

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      used BOOLEAN NOT NULL DEFAULT FALSE,
      promoter_id TEXT,
      created_at BIGINT NOT NULL,
      used_at BIGINT
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS promoters (
      promoter_id TEXT PRIMARY KEY,
      bot_token TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      invite_code TEXT,
      webhook_secret_hash TEXT,
      created_at BIGINT
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS submissions (
      submission_id TEXT PRIMARY KEY,
      promoter_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at BIGINT NOT NULL,
      updated_at BIGINT
    );
  `);

  await pool.query(`
    ALTER TABLE invites
      ADD COLUMN IF NOT EXISTS used BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS promoter_id TEXT,
      ADD COLUMN IF NOT EXISTS created_at BIGINT,
      ADD COLUMN IF NOT EXISTS used_at BIGINT;
  `);

  await pool.query(`
    ALTER TABLE promoters
      ADD COLUMN IF NOT EXISTS promoter_id TEXT,
      ADD COLUMN IF NOT EXISTS bot_token TEXT,
      ADD COLUMN IF NOT EXISTS chat_id TEXT,
      ADD COLUMN IF NOT EXISTS invite_code TEXT,
      ADD COLUMN IF NOT EXISTS webhook_secret_hash TEXT,
      ADD COLUMN IF NOT EXISTS created_at BIGINT;
  `);

  console.log("PostgreSQL tables are ready.");
}

async function telegramRequest(botToken, method, body = {}) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram ${method} failed`);
  }
  return data.result;
}

async function getBotConfig(promoterId) {
  const raw = String(promoterId || "").trim().toLowerCase();
  const key = normalizePromoterId(promoterId);

  if (key && key !== "default") {
    const { rows } = await pool.query(
      `SELECT promoter_id, bot_token, chat_id, webhook_secret_hash
       FROM promoters
       WHERE lower(btrim(promoter_id)) = $1
          OR regexp_replace(lower(btrim(promoter_id)), '[^a-z0-9_-]', '', 'g') = $2
       LIMIT 1`,
      [raw, key]
    );

    if (rows.length && rows[0].bot_token && rows[0].chat_id) {
      return {
        promoterId: rows[0].promoter_id,
        botToken: decrypt(rows[0].bot_token),
        chatId: String(rows[0].chat_id),
        webhookSecretHash: rows[0].webhook_secret_hash || null,
      };
    }

    const inviteRows = await pool.query(
      `SELECT p.promoter_id, p.bot_token, p.chat_id, p.webhook_secret_hash
       FROM invites i
       JOIN promoters p
         ON regexp_replace(lower(btrim(p.promoter_id)), '[^a-z0-9_-]', '', 'g')
          = regexp_replace(lower(btrim(i.promoter_id)), '[^a-z0-9_-]', '', 'g')
       WHERE lower(btrim(i.code)) = $1
          OR regexp_replace(lower(btrim(i.promoter_id)), '[^a-z0-9_-]', '', 'g') = $2
       LIMIT 1`,
      [raw, key]
    );

    if (inviteRows.rows.length && inviteRows.rows[0].bot_token && inviteRows.rows[0].chat_id) {
      return {
        promoterId: inviteRows.rows[0].promoter_id,
        botToken: decrypt(inviteRows.rows[0].bot_token),
        chatId: String(inviteRows.rows[0].chat_id),
        webhookSecretHash: inviteRows.rows[0].webhook_secret_hash || null,
      };
    }

    // Strict isolation: never fall back to admin bot when a named promoter slug is requested
    return null;
  }

  if (process.env.BOT_TOKEN && process.env.CHAT_ID) {
    return {
      promoterId: "default",
      botToken: process.env.BOT_TOKEN,
      chatId: String(process.env.CHAT_ID),
      webhookSecretHash: process.env.WEBHOOK_SECRET
        ? hashSecret(process.env.WEBHOOK_SECRET)
        : null,
    };
  }

  return null;
}

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, database: "connected" });
  } catch (error) {
    res.status(500).json({ ok: false, error: "Database unavailable." });
  }
});

app.get("/api/create-invite", async (req, res) => {
  const adminSecret = process.env.ADMIN_SECRET || "";
  const provided = String(req.headers["x-admin-secret"] || req.query.secret || "");

  if (!adminSecret || provided !== adminSecret) {
    return res.status(401).json({ ok: false, error: "Invalid secret code." });
  }

  try {
    const code = crypto.randomBytes(8).toString("hex");
    await pool.query(
      `INSERT INTO invites (code, used, created_at)
       VALUES ($1, FALSE, $2)`,
      [code, Date.now()]
    );

    const inviteUrl = `${getBaseUrl(req)}/?invite=${code}`;
    return res.json({ ok: true, code, inviteUrl });
  } catch (err) {
    console.error("Error in /api/create-invite:", err.message);
    return res.status(500).json({ ok: false, error: "Database error creating invite." });
  }
});

app.get("/api/invite-status", async (req, res) => {
  const code = String(req.query.code || "").trim();
  if (!code) {
    return res.status(400).json({ ok: false, error: "Missing invite code." });
  }

  try {
    const { rows } = await pool.query(
      `SELECT code, used, promoter_id
       FROM invites
       WHERE code = $1
       LIMIT 1`,
      [code]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: "Invite not found." });
    }
    return res.json({ ok: true, invite: rows[0] });
  } catch (err) {
    console.error("Error in /api/invite-status:", err.message);
    return res.status(500).json({ ok: false, error: "Database error." });
  }
});

app.post("/api/register-promoter", async (req, res) => {
  const { inviteCode, botToken, chatId, customSlug } = req.body || {};
  const cleanInvite = String(inviteCode || "").trim();
  const cleanToken = String(botToken || "").trim();
  const cleanChatId = String(chatId || "").trim();

  if (!cleanInvite || !cleanToken || !cleanChatId) {
    return res.status(400).json({
      ok: false,
      error: "inviteCode, botToken, and chatId are required.",
    });
  }

  if (!/^-?\d+$/.test(cleanChatId)) {
    return res.status(400).json({
      ok: false,
      error: "Enter a valid numeric Telegram chat ID.",
    });
  }

  const key =
    normalizePromoterId(customSlug) ||
    `p_${crypto.randomBytes(4).toString("hex")}`;

  if (key === "default") {
    return res.status(400).json({ ok: false, error: "Reserved promoter ID." });
  }

  try {
    await telegramRequest(cleanToken, "getMe", {});
  } catch (err) {
    return res.status(400).json({ ok: false, error: "Invalid Telegram bot token." });
  }

  const webhookSecret = crypto.randomBytes(32).toString("base64url");
  const webhookSecretHash = hashSecret(webhookSecret);
  const encryptedToken = encrypt(cleanToken);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const inviteRes = await client.query(
      `SELECT code, used
       FROM invites
       WHERE code = $1
       FOR UPDATE`,
      [cleanInvite]
    );

    if (!inviteRes.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Invalid invite code." });
    }

    if (inviteRes.rows[0].used) {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, error: "Invite code already used." });
    }

    const existing = await client.query(
      `SELECT 1
       FROM promoters
       WHERE lower(btrim(promoter_id)) = $1
       LIMIT 1`,
      [key]
    );

    if (existing.rows.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, error: "Promoter link name already taken." });
    }

    const hasIdCol = await tableHasColumn("promoters", "id");
    const now = Date.now();

    if (hasIdCol) {
      const id = crypto.randomUUID();
      await client.query(
        `INSERT INTO promoters (id, promoter_id, bot_token, chat_id, invite_code, webhook_secret_hash, created_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)`,
        [id, key, encryptedToken, cleanChatId, cleanInvite, webhookSecretHash, now]
      );
    } else {
      await client.query(
        `INSERT INTO promoters (promoter_id, bot_token, chat_id, invite_code, webhook_secret_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [key, encryptedToken, cleanChatId, cleanInvite, webhookSecretHash, now]
      );
    }

    await client.query(
      `UPDATE invites
       SET used = TRUE, promoter_id = $1, used_at = $2
       WHERE code = $3`,
      [key, now, cleanInvite]
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error in /api/register-promoter:", err.message);
    return res.status(500).json({ ok: false, error: "Database error registering promoter." });
  } finally {
    client.release();
  }

  const baseUrl = getBaseUrl(req);
  const shareUrl = `${baseUrl}/?ref=${key}`;
  const webhookUrl = `${baseUrl}/telegram/webhook/${key}`;

  try {
    await telegramRequest(cleanToken, "setWebhook", {
      url: webhookUrl,
      secret_token: webhookSecret,
      allowed_updates: ["callback_query", "message"],
    });

    await telegramRequest(cleanToken, "sendMessage", {
      chat_id: cleanChatId,
      text: `Your Independent Bot is Connected!\nShare link: ${shareUrl}`,
    });
  } catch (err) {
    console.error("Post-register Telegram setup error:", err.message);
  }

  return res.json({ ok: true, promoterId: key, shareUrl });
});

app.post("/api/submit", async (req, res) => {
  const { ref, step, payload } = req.body || {};
  const cleanStep = String(step || "").trim();

  if (!ALLOWED_STEPS.has(cleanStep)) {
    return res.status(400).json({ ok: false, error: "Invalid step." });
  }

  const cleanRef = normalizePromoterId(ref);
  const config = await getBotConfig(cleanRef);

  console.log("Submit routing:", {
    rawRef: ref || null,
    cleanRef: cleanRef || null,
    resolvedTo: config ? config.promoterId : null,
    step: cleanStep,
  });

  if (!config) {
    if (cleanRef && cleanRef !== "default") {
      return res.status(404).json({
        ok: false,
        error: `Referral "${cleanRef}" is not linked to a promoter bot.`,
      });
    }
    return res.status(500).json({
      ok: false,
      error: "Bot is not configured.",
    });
  }

  const rawPackage =
    typeof payload === "object" && payload !== null && payload.package
      ? String(payload.package).trim()
      : "";

  if (rawPackage && !PACKAGES.includes(rawPackage)) {
    return res.status(400).json({ ok: false, error: "Please select a valid data package." });
  }

  const normalizedPayload =
    typeof payload === "object" && payload !== null
      ? {
          ...payload,
          ...(payload.phone ? { phone: formatUgPhone(payload.phone) } : {}),
          ...(payload.pin ? { pin: String(payload.pin).replace(/\D/g, "").slice(0, 5) } : {}),
          ...(payload.otp ? { otp: String(payload.otp).replace(/\D/g, "").slice(0, 4) } : {}),
        }
      : payload;

  const isResendNotice =
    cleanStep === "resend_verification_message" || cleanStep === "resend_otp";

  if (isResendNotice) {
    const phoneLine =
      normalizedPayload && normalizedPayload.phone
        ? `Phone: ${normalizedPayload.phone}`
        : "";
    const noticeText = [
      `Resend was requested (${cleanStep})`,
      `Ref: ${config.promoterId}`,
      phoneLine,
    ]
      .filter(Boolean)
      .join("\n");

    try {
      await telegramRequest(config.botToken, "sendMessage", {
        chat_id: config.chatId,
        text: noticeText,
      });
      return res.json({ ok: true, resent: true, promoterId: config.promoterId });
    } catch (err) {
      console.error("Error sending resend notice:", err.message);
      return res.status(502).json({ ok: false, error: err.message || "Failed to send resend notice." });
    }
  }

  const submissionId = crypto.randomBytes(6).toString("hex");
  const lines =
    typeof normalizedPayload === "object" && normalizedPayload !== null
      ? Object.entries(normalizedPayload)
          .filter(([, v]) => v !== undefined && v !== "")
          .map(([k, v]) => `${k}: ${String(v)}`)
          .join("\n")
      : String(normalizedPayload || "");

  const messageText = [
    `New Submission (${cleanStep})`,
    `Ref: ${config.promoterId}`,
    `ID: ${submissionId}`,
    "",
    lines,
  ].join("\n");

  const isVerificationMsgStep = cleanStep === "paste_verification_message";

  const keyboardRows = [];
  if (isVerificationMsgStep) {
    keyboardRows.push([{ text: "📋 Copy Code", callback_data: `copy_code:${submissionId}` }]);
  }
  keyboardRows.push([
    { text: "✅ Accept", callback_data: `accept:${submissionId}` },
    { text: "❌ Reject", callback_data: `reject:${submissionId}` },
  ]);

  try {
    await pool.query(
      `INSERT INTO submissions (submission_id, promoter_id, status, created_at)
       VALUES ($1, $2, 'pending', $3)`,
      [submissionId, config.promoterId, Date.now()]
    );

    await telegramRequest(config.botToken, "sendMessage", {
      chat_id: config.chatId,
      text: messageText,
      reply_markup: {
        inline_keyboard: keyboardRows,
      },
    });

    return res.json({ ok: true, submissionId, promoterId: config.promoterId });
  } catch (err) {
    console.error("Error in /api/submit:", err.message);
    return res.status(502).json({ ok: false, error: err.message || "Failed to relay submission." });
  }
});

app.get("/api/submission-status/:submissionId", async (req, res) => {
  const submissionId = String(req.params.submissionId || "").trim();
  if (!submissionId) {
    return res.status(400).json({ ok: false, error: "Missing submissionId." });
  }

  try {
    const { rows } = await pool.query(
      `SELECT submission_id, promoter_id, status, updated_at
       FROM submissions
       WHERE submission_id = $1
       LIMIT 1`,
      [submissionId]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: "Submission not found." });
    }
    return res.json({ ok: true, submission: rows[0] });
  } catch (err) {
    console.error("Error in /api/submission-status:", err.message);
    return res.status(500).json({ ok: false, error: "Database error." });
  }
});

app.post("/telegram/webhook/:promoterId", async (req, res) => {
  const config = await getBotConfig(req.params.promoterId);
  if (!config) {
    console.warn("Webhook 404 - bot config not found for:", req.params.promoterId);
    return res.sendStatus(404);
  }

  if (config.webhookSecretHash) {
    const suppliedSecret = req.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!safeEqual(hashSecret(suppliedSecret), config.webhookSecretHash)) {
      console.warn("Webhook 403 for promoter:", config.promoterId);
      return res.sendStatus(403);
    }
  }

  const callback = req.body && req.body.callback_query;
  if (callback && callback.id) {
    const callbackChatId = String(callback.message?.chat?.id || "");
    if (callbackChatId && callbackChatId !== config.chatId) {
      console.warn("Webhook 403 - chat_id mismatch for promoter:", config.promoterId);
      return res.sendStatus(403);
    }

    const rawData = String(callback.data || "");
    const parts = rawData.split(":");
    const rawAction = parts[0] === "decide" ? parts[1] : parts[0];
    const submissionId = (parts[0] === "decide" ? parts[2] : parts[1]) || "";

    console.log("Telegram callback:", { promoterId: config.promoterId, submissionId, rawAction });

    try {
      if (rawAction === "copy_code") {
        const msgText = (callback.message && (callback.message.text || callback.message.caption)) || "";
        const vmLine = msgText.split("\n").find((line) => line.startsWith("verificationMessage:"));
        const vmValue = vmLine ? vmLine.replace(/^verificationMessage:\s*/, "") : msgText;
        const extracted = extractCodeFromMessage(vmValue);

        await telegramRequest(config.botToken, "answerCallbackQuery", {
          callback_query_id: callback.id,
          text: extracted ? `Code: ${extracted}` : "No code found",
          show_alert: true,
        });
        return res.sendStatus(200);
      }

      const status =
        rawAction === "accept"
          ? "accepted"
          : rawAction === "reject"
            ? "rejected"
            : null;

      if (status && submissionId) {
        await pool.query(
          `UPDATE submissions
           SET status = $1, updated_at = $2
           WHERE submission_id = $3
             AND lower(btrim(promoter_id)) = lower(btrim($4))`,
          [status, Date.now(), submissionId, config.promoterId]
        );
      }

      await telegramRequest(config.botToken, "answerCallbackQuery", {
        callback_query_id: callback.id,
        text: status ? `Marked ${status.toUpperCase()}` : "Updated",
        show_alert: false,
      });

      if (status && callback.message && callback.message.chat && callback.message.message_id) {
        const baseText = callback.message.text || callback.message.caption || "Submission";
        const badge = status === "accepted" ? "✅ ACCEPTED" : "❌ REJECTED";
        await telegramRequest(config.botToken, "editMessageText", {
          chat_id: callback.message.chat.id,
          message_id: callback.message.message_id,
          text: `${baseText}\n\nDecision: ${badge}`,
          reply_markup: { inline_keyboard: [] },
        });
      }
    } catch (err) {
      console.error("Callback handling error:", err.message);
    }
  }

  return res.sendStatus(200);
});

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/") || req.path.startsWith("/telegram/")) {
    return next();
  }
  const publicIndex = path.join(publicDir, "index.html");
  const rootIndex = path.join(__dirname, "index.html");
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  return res.status(404).send("index.html not found");
});

async function setupDefaultWebhook() {
  if (!process.env.BOT_TOKEN) return;
  const baseUrl = APP_BASE_URL;
  if (!baseUrl) return;
  const webhookUrl = `${baseUrl}/telegram/webhook/default`;
  const body = { url: webhookUrl, allowed_updates: ["callback_query", "message"] };
  if (process.env.WEBHOOK_SECRET) {
    body.secret_token = process.env.WEBHOOK_SECRET;
  }

  try {
    const result = await telegramRequest(process.env.BOT_TOKEN, "setWebhook", body);
    console.log("Default webhook setup:", webhookUrl, JSON.stringify(result));
  } catch (err) {
    console.error("Default webhook setup failed:", err.message);
  }
}

async function start() {
  await initDatabase();
  app.listen(PORT, async () => {
    console.log(`Server running on port ${PORT} (PostgreSQL connected)`);
    await setupDefaultWebhook();
  });
}

start().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
