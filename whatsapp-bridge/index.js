import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";

dotenv.config({ quiet: true });

const AUTH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "auth_info");
const RECONNECT_DELAYS_MS = [5000, 10000, 20000, 30000];
const FALLBACK_WA_VERSION = [2, 3000, 1057620564];
const REQUEST_TIMEOUT_MS = 20000;
const REPLY_PREFIX = "[CTB]";

const PAGES_WEBHOOK_URL = (process.env.PAGES_WEBHOOK_URL ?? "").trim();
const WEBHOOK_SECRET = (process.env.WEBHOOK_SECRET ?? "").trim();
const REPLY_IN_CHAT = /^(1|true|yes|on)$/i.test((process.env.REPLY_IN_CHAT ?? "true").trim());

let socket = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let shuttingDown = false;

function fatal(message) {
  console.error(`${REPLY_PREFIX} ${message}`);
  process.exit(1);
}

if (!PAGES_WEBHOOK_URL) {
  fatal("PAGES_WEBHOOK_URL is missing. Copy .env.example to .env and fill it in.");
}
if (!WEBHOOK_SECRET) {
  fatal("WEBHOOK_SECRET is missing. It must match the Pages WEBHOOK_SECRET.");
}
try {
  new URL(PAGES_WEBHOOK_URL);
} catch {
  fatal(`PAGES_WEBHOOK_URL is not a valid URL: ${PAGES_WEBHOOK_URL}`);
}

/**
 * Canonical form: "<user>@<server>". Strips the linked-device suffix
 * ("12345:7@s.whatsapp.net" -> "12345@s.whatsapp.net") and normalises bare
 * phone numbers to the WhatsApp user server.
 */
function normalizeJid(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;

  if (!raw.includes("@")) {
    const digits = raw.replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : null;
  }

  const at = raw.lastIndexOf("@");
  const user = raw.slice(0, at).split(":")[0].replace(/^\+/, "");
  const server = raw.slice(at + 1);
  if (!user || !server) return null;
  return `${user}@${server}`;
}

/** All of our own JIDs (phone-number JID + LID), both full and bare forms. */
function selfIdentifiers(user) {
  const ids = new Set();
  for (const value of [user?.id, user?.lid, user?.phoneNumber]) {
    const jid = normalizeJid(value);
    if (!jid) continue;
    ids.add(jid);
    ids.add(jid.slice(0, jid.lastIndexOf("@")));
  }
  return ids;
}

/** True only for the "Message Yourself" chat, matching our own JID or LID. */
function isSelfChat(key, selfIds) {
  if (!key || selfIds.size === 0) return false;
  for (const value of [key.remoteJid, key.remoteJidAlt]) {
    const jid = normalizeJid(value);
    if (!jid) continue;
    if (selfIds.has(jid)) return true;
    if (selfIds.has(jid.slice(0, jid.lastIndexOf("@")))) return true;
  }
  return false;
}

function isGroupJid(jid) {
  return typeof jid === "string" && jid.endsWith("@g.us");
}

function extractText(message) {
  if (!message || typeof message !== "object") return null;

  let content = message;
  content = content.ephemeralMessage?.message ?? content;
  content = content.viewOnceMessage?.message ?? content;
  content = content.viewOnceMessageV2?.message ?? content;
  content = content.viewOnceMessageV2Extension?.message ?? content;

  const text = content.conversation ?? content.extendedTextMessage?.text;
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  return trimmed || null;
}

function isOwnReply(text) {
  return text.toLowerCase().startsWith(REPLY_PREFIX.toLowerCase());
}

function singleLine(value, maxLength = 400) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function summarize(payload) {
  const decision =
    typeof payload?.decision === "string"
      ? payload.decision
      : payload?.accepted
        ? "accepted"
        : "unknown";

  let detail;
  if (typeof payload?.reason === "string" && payload.reason.trim()) {
    detail = payload.reason.trim();
  } else if (payload?.rr !== null && payload?.rr !== undefined) {
    detail = `R:R ${payload.rr}`;
  } else if (payload?.trade_id !== undefined && payload?.trade_id !== null) {
    detail = `trade #${payload.trade_id}`;
  } else if (payload?.signal_id !== undefined && payload?.signal_id !== null) {
    detail = `signal #${payload.signal_id}`;
  } else {
    detail = "accepted";
  }

  return { decision, detail: singleLine(detail) };
}

async function forwardSignal(text) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(PAGES_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WEBHOOK_SECRET}`,
      },
      body: JSON.stringify({ raw_text: text }),
      signal: controller.signal,
    });

    const raw = await res.text();
    let payload = null;
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        // Leave payload null and fall back to the raw response below.
      }
    }

    if (!res.ok) {
      const message =
        payload?.error?.message ?? (singleLine(raw) || res.statusText || "request failed");
      return { decision: "error", detail: singleLine(`HTTP ${res.status}: ${message}`) };
    }

    return summarize(payload);
  } catch (err) {
    const detail =
      err?.name === "AbortError"
        ? "webhook request timed out"
        : err?.message ?? String(err);
    return { decision: "error", detail: singleLine(detail) };
  } finally {
    clearTimeout(timer);
  }
}

async function handleMessage(conn, msg, selfIds) {
  const key = msg?.key;
  if (!key?.fromMe) return;
  if (isGroupJid(key.remoteJid)) return;
  if (!isSelfChat(key, selfIds)) return;

  const text = extractText(msg.message);
  if (!text) return;
  if (isOwnReply(text)) return;

  const chatJid = key.remoteJid;
  console.log(`${REPLY_PREFIX} Forwarding self-chat message ${key.id ?? ""} (${text.length} chars)`);

  const result = await forwardSignal(text);
  console.log(`${REPLY_PREFIX} ${result.decision}: ${result.detail}`);

  if (REPLY_IN_CHAT && chatJid) {
    const reply = `${REPLY_PREFIX} Decision: ${result.decision} | ${result.detail}`;
    try {
      await conn.sendMessage(chatJid, { text: reply });
    } catch (err) {
      console.error(`${REPLY_PREFIX} Could not send chat reply: ${err?.message ?? err}`);
    }
  }
}

function nextReconnectDelay() {
  const index = Math.min(reconnectAttempts, RECONNECT_DELAYS_MS.length - 1);
  const delay = RECONNECT_DELAYS_MS[index];
  reconnectAttempts += 1;
  return delay;
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;

  const delay = nextReconnectDelay();
  console.warn(
    `${REPLY_PREFIX} Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})...`,
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start().catch((err) => {
      console.error(`${REPLY_PREFIX} Reconnect failed: ${err?.stack ?? err}`);
      scheduleReconnect();
    });
  }, delay);
}

async function resolveWaVersion() {
  try {
    const { version, isLatest } = await fetchLatestWaWebVersion();
    if (Array.isArray(version) && version.length === 3) {
      console.log(
        `${REPLY_PREFIX} WhatsApp Web version ${version.join(".")}${isLatest ? " (latest)" : ""}.`,
      );
      return version;
    }
  } catch (err) {
    console.warn(`${REPLY_PREFIX} fetchLatestWaWebVersion failed: ${err?.message ?? err}`);
  }

  try {
    const { version } = await fetchLatestBaileysVersion();
    if (Array.isArray(version) && version.length === 3) {
      console.warn(`${REPLY_PREFIX} Falling back to Baileys version ${version.join(".")}.`);
      return version;
    }
  } catch (err) {
    console.warn(`${REPLY_PREFIX} fetchLatestBaileysVersion failed: ${err?.message ?? err}`);
  }

  console.warn(
    `${REPLY_PREFIX} Falling back to bundled WhatsApp Web version ${FALLBACK_WA_VERSION.join(".")}.`,
  );
  return FALLBACK_WA_VERSION;
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const version = await resolveWaVersion();

  const conn = makeWASocket({
    auth: state,
    version,
    browser: ["Ubuntu", "Chrome", "124.0.0.0"],
    markOnlineOnConnect: false,
  });
  socket = conn;

  conn.ev.on("creds.update", saveCreds);

  conn.ev.on("connection.update", (update) => {
    if (socket !== conn) return;

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("");
      console.log(`${REPLY_PREFIX} ==================== SCAN QR CODE ====================`);
      console.log(`${REPLY_PREFIX} WhatsApp > Linked devices > Link a device`);
      qrcode.generate(qr, { small: true });
      console.log(`${REPLY_PREFIX} ======================================================`);
      console.log("");
    }

    if (connection === "open") {
      reconnectAttempts = 0;
      const ids = [...selfIdentifiers(conn.user)];
      console.log(`${REPLY_PREFIX} Connected as ${ids.join(", ") || "unknown"}.`);
      console.log(`${REPLY_PREFIX} Forwarding only the Message Yourself chat to ${PAGES_WEBHOOK_URL}`);
      console.log(`${REPLY_PREFIX} Chat replies are ${REPLY_IN_CHAT ? "enabled" : "disabled"}.`);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;

      if (statusCode === DisconnectReason.loggedOut) {
        shuttingDown = true;
        console.error(
          `${REPLY_PREFIX} Session logged out. Delete auth_info and restart to scan a new QR code.`,
        );
        process.exit(1);
      }

      console.warn(
        `${REPLY_PREFIX} Connection closed${statusCode ? ` (${statusCode})` : ""}.`,
      );
      scheduleReconnect();
    }
  });

  conn.ev.on("messages.upsert", ({ messages, type }) => {
    if (socket !== conn || type !== "notify") return;

    const selfIds = selfIdentifiers(conn.user);
    for (const msg of messages) {
      handleMessage(conn, msg, selfIds).catch((err) => {
        console.error(`${REPLY_PREFIX} Message handler failed: ${err?.stack ?? err}`);
      });
    }
  });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${REPLY_PREFIX} ${signal} received; closing WhatsApp connection.`);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    socket?.end(undefined).catch(() => {});
  } catch {
    // Already closed.
  }

  setTimeout(() => process.exit(0), 250);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

start().catch((err) => {
  console.error(`${REPLY_PREFIX} Failed to start: ${err?.stack ?? err}`);
  scheduleReconnect();
});
