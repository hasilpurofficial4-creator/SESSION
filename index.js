/**
 * BANU SAEED HOSPITAL - Clean WhatsApp Bot
 * Replaces the broken obfuscated bot with a clean Baileys-based implementation.
 * 
 * Features:
 * - Multi-file auth state (session/ folder)
 * - SESSION_ID restoration from env (base64 encoded)
 * - QR code pairing for new sessions
 * - .sendoutbox command to process message queue
 * - Auto-send queue every 30 seconds
 * - .ping / .status commands
 */

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const express = require('express');

// ─── Config ──────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT) || 3001;
const ADMIN_NUMBER = process.env.ADMIN_NUMBER || '923299931199';
const SESSION_DIR = path.join(__dirname, 'session');
const OUTBOX_PATH = path.join(__dirname, 'data', 'outbox.json');

// ─── Outbox Helpers ──────────────────────────────────────────────────────────

function readOutbox() {
  try {
    if (!fs.existsSync(OUTBOX_PATH)) return [];
    return JSON.parse(fs.readFileSync(OUTBOX_PATH, 'utf8'));
  } catch { return []; }
}

function writeOutbox(data) {
  try {
    const dir = path.dirname(OUTBOX_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(OUTBOX_PATH, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('[OUTBOX] Write error:', err.message);
  }
}

// ─── Session Restore from SESSION_ID ─────────────────────────────────────────

function restoreSession() {
  const sessionId = process.env.SESSION_ID;
  if (!sessionId) {
    console.log('[SESSION] No SESSION_ID env var. Will generate QR for pairing.');
    return false;
  }

  try {
    if (!fs.existsSync(SESSION_DIR)) {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    // Check if session already has valid creds
    const credsFile = path.join(SESSION_DIR, 'creds.json');
    if (fs.existsSync(credsFile)) {
      const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
      if (creds.me) {
        console.log('[SESSION] Existing valid session found for ' + (creds.me.id || 'unknown'));
        return true;
      }
    }

    // Try to decode SESSION_ID (format: PREFIX~base64data)
    console.log('[SESSION] Restoring session from SESSION_ID...');
    const base64Data = sessionId.includes('~') ? sessionId.split('~').slice(1).join('~') : sessionId;
    const buffer = Buffer.from(base64Data, 'base64');

    // Try as ZIP first (contains session folder structure)
    try {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip(buffer);
      const entries = zip.getEntries();

      if (entries.length > 0) {
        zip.extractAllTo(SESSION_DIR, true);
        console.log('[SESSION] Extracted ZIP with ' + entries.length + ' files');
        return true;
      }
    } catch (zipErr) {
      // Not a ZIP, try as JSON
    }

    // Try as JSON (creds data)
    try {
      const jsonStr = buffer.toString('utf8');
      const json = JSON.parse(jsonStr);
      if (json.creds || json.me || json.account) {
        // Write as creds.json
        fs.writeFileSync(credsFile, JSON.stringify(json, null, 2), 'utf8');
        console.log('[SESSION] Restored creds from SESSION_ID JSON');
        return true;
      }
    } catch (jsonErr) {
      // Not JSON either
    }

    // Try writing raw decoded content as creds.json
    try {
      const jsonStr = buffer.toString('utf8');
      const json = JSON.parse(jsonStr);
      fs.writeFileSync(credsFile, JSON.stringify(json, null, 2), 'utf8');
      console.log('[SESSION] Restored raw SESSION_ID as creds.json');
      return true;
    } catch (_) {}

    console.log('[SESSION] Could not decode SESSION_ID format. Will generate QR.');
    return false;

  } catch (err) {
    console.error('[SESSION] Restore error:', err.message);
    return false;
  }
}

// ─── Process Message Queue ───────────────────────────────────────────────────

async function processOutbox(sock) {
  const outbox = readOutbox();
  const pending = outbox.filter(m => !m.sent);

  if (pending.length === 0) return { processed: 0, failed: 0 };

  let processed = 0;
  let failed = 0;

  for (const entry of pending) {
    try {
      const target = entry.to.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
      await sock.sendMessage(target, { text: entry.message });
      entry.sent = true;
      entry.sentAt = new Date().toISOString();
      entry.error = null;
      processed++;
      console.log('[OUTBOX] Sent to +' + entry.to);
    } catch (err) {
      entry.error = err.message;
      failed++;
      console.error('[OUTBOX] Failed to +' + entry.to + ': ' + err.message);
    }
  }

  // Clean old sent messages (keep 1 hour)
  const cleaned = outbox.filter(m => {
    if (!m.sent) return true;
    return (Date.now() - new Date(m.sentAt).getTime()) < 3600000;
  });
  writeOutbox(cleaned.length > 200 ? cleaned.slice(-200) : cleaned);

  return { processed, failed };
}

let loggedOutOnce = false;

// ─── Main Bot ────────────────────────────────────────────────────────────────

async function startBot() {
  // Try to restore session from SESSION_ID (only if not previously logged out)
  if (!loggedOutOnce) {
    restoreSession();
  }

  // Ensure session dir exists
  if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

  // Try to get latest version, fallback to default
  let waVersion = [2, 2413, 1];
  try {
    const baileys = require('@whiskeysockets/baileys');
    if (typeof baileys.fetchLatestBaileysVersion === 'function') {
      const { version } = await baileys.fetchLatestBaileysVersion();
      waVersion = version;
      console.log('[BOT] Using Baileys WA version: ' + waVersion.join('.'));
    }
  } catch (_) {}

  const sock = makeWASocket({
    version: waVersion,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: true,
    browser: ['Banu Saeed Hospital', 'Chrome', '1.0.0'],
    generateHighQualityLinkPreview: false,
  });

  // Save creds on update
  sock.ev.on('creds.update', saveCreds);

  // Connection handler
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('[QR] New QR code generated. Scan in WhatsApp > Linked Devices.');
    }

    if (connection === 'open') {
      console.log('═══════════════════════════════════════════');
      console.log('  WhatsApp Bot CONNECTED');
      console.log('  Account: ' + (sock.user?.id || 'unknown'));
      console.log('═══════════════════════════════════════════');

      // Process outbox immediately on connect
      const result = await processOutbox(sock);
      if (result.processed > 0) {
        console.log('[OUTBOX] Initial send: ' + result.processed + ' sent, ' + result.failed + ' failed');
      }

      // Auto-process every 30 seconds
      setInterval(async () => {
        try {
          const r = await processOutbox(sock);
          if (r.processed > 0) {
            console.log('[OUTBOX] Auto-send: ' + r.processed + ' sent');
          }
        } catch (err) {
          console.error('[OUTBOX] Auto-send error:', err.message);
        }
      }, 30000);
    }

    if (connection === 'close') {
      const reason = lastDisconnect?.error?.output?.statusCode;
      console.log('[CONN] Connection closed. Reason code: ' + reason);

      if (reason === DisconnectReason.loggedOut) {
        console.log('[CONN] Session LOGGED OUT (401).');
        // Clear session dir
        try {
          const files = fs.readdirSync(SESSION_DIR);
          for (const f of files) {
            fs.unlinkSync(path.join(SESSION_DIR, f));
          }
        } catch (_) {}

        if (!loggedOutOnce) {
          loggedOutOnce = true;
          console.log('[CONN] SESSION_ID is invalid. Generating new QR for pairing...');
          console.log('[CONN] Scan the QR code in WhatsApp > Linked Devices > Link a Device');
          // Restart once to generate fresh QR (without trying old SESSION_ID)
          setTimeout(startBot, 2000);
        } else {
          console.log('[CONN] Waiting 60s before retry (scan QR code from Railway logs)...');
          setTimeout(startBot, 60000);
        }
      } else {
        console.log('[CONN] Reconnecting in 5s...');
        setTimeout(startBot, 5000);
      }
    }
  });

  // Message handler
  sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0];
    if (!msg.message) return;

    const chatId = msg.key.remoteJid;
    const text = msg.message.conversation
      || msg.message.extendedTextMessage?.text
      || '';

    if (!text.startsWith('.')) return;

    const parts = text.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();

    try {
      // .ping
      if (cmd === '.ping') {
        const start = Date.now();
        await sock.sendMessage(chatId, { text: 'Pong!' });
        const latency = Date.now() - start;
        await sock.sendMessage(chatId, {
          text: '*BANU SAEED HOSPITAL Bot*\nLatency: ' + latency + 'ms\nStatus: Online'
        });
      }

      // .sendoutbox
      if (cmd === '.sendoutbox') {
        const sub = (parts[1] || '').toLowerCase();

        if (sub === 'status') {
          const outbox = readOutbox();
          const pending = outbox.filter(m => !m.sent).length;
          const sent = outbox.filter(m => m.sent).length;
          await sock.sendMessage(chatId, {
            text: '*QUEUE STATUS*\nPending: ' + pending + '\nSent: ' + sent + '\nAuto-send: every 30s'
          });
          return;
        }

        const result = await processOutbox(sock);
        const outbox = readOutbox();
        const pending = outbox.filter(m => !m.sent).length;
        await sock.sendMessage(chatId, {
          text: '*QUEUE PROCESSED*\nSent: ' + result.processed + '\nFailed: ' + result.failed + '\nRemaining: ' + pending
        });
      }

      // .status
      if (cmd === '.status') {
        const outbox = readOutbox();
        const pending = outbox.filter(m => !m.sent).length;
        await sock.sendMessage(chatId, {
          text: '*BANU SAEED HOSPITAL*\nBot: Online\nAccount: ' + (sock.user?.id || 'unknown') + '\nPending messages: ' + pending + '\nUptime: ' + Math.floor(process.uptime()) + 's'
        });
      }

    } catch (err) {
      console.error('[CMD] Error handling ' + cmd + ':', err.message);
      try {
        await sock.sendMessage(chatId, { text: 'Error: ' + err.message });
      } catch (_) {}
    }
  });
}

// ─── Minimal Express for health check (bot's own port) ───────────────────────

const botApp = express();
botApp.get('/', (req, res) => {
  res.json({ bot: 'running', uptime: Math.floor(process.uptime()) + 's' });
});

botApp.listen(PORT, () => {
  console.log('[BOT] Express health check on port ' + PORT);
});

// ─── Start ───────────────────────────────────────────────────────────────────

console.log('═══════════════════════════════════════════════');
console.log('  BANU SAEED HOSPITAL - WhatsApp Bot');
console.log('  Admin: +' + ADMIN_NUMBER);
console.log('═══════════════════════════════════════════════');

startBot().catch(err => {
  console.error('[FATAL] Bot failed to start:', err.message);
  process.exit(1);
});

// Prevent crashes
process.on('uncaughtException', (err) => {
  console.error('[BOT] Uncaught:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[BOT] Unhandled rejection:', reason);
});
