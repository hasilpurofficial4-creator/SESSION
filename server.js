/**
 * Banu Saeed Hospital - WhatsApp API Server
 * 
 * This is the main entry point for Railway deployment.
 * It runs:
 *   1. Express HTTP API on process.env.PORT (for Vercel frontend to call)
 *   2. The obfuscated WhatsApp bot (index.js) as a child process
 *   3. A direct Baileys sender that processes the outbox queue independently
 *      (bypasses the bot's broken command system)
 */

const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 1000;
const API_SECRET = process.env.API_SECRET || 'banu-saeed-secret-2024';
const ADMIN_NUMBER = process.env.ADMIN_NUMBER || '923299931199';
const OUTBOX_PATH = path.join(__dirname, 'data', 'outbox.json');
const SESSION_PATH = path.join(__dirname, 'database', 'sessions');

// Track WhatsApp connection state from bot stdout
let whatsappConnected = false;
let botLogs = []; // last 50 log lines for diagnostics

// Direct Baileys sender state
let senderSock = null;
let senderConnected = false;
let senderBusy = false;

// ─── Helpers ────────────────────────────────────────────────────────────────

function readOutbox() {
  try {
    if (!fs.existsSync(OUTBOX_PATH)) {
      fs.writeFileSync(OUTBOX_PATH, '[]', 'utf8');
      return [];
    }
    return JSON.parse(fs.readFileSync(OUTBOX_PATH, 'utf8'));
  } catch {
    return [];
  }
}

function writeOutbox(data) {
  try {
    const dir = path.dirname(OUTBOX_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(OUTBOX_PATH, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Failed to write outbox:', err.message);
    return false;
  }
}

function authMiddleware(req, res, next) {
  const { secret } = req.body;
  if (secret !== API_SECRET) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  next();
}

// ─── Health Check ────────────────────────────────────────────────────────────

app.get('/', (req, res) => {
  const outbox = readOutbox();
  const pending = outbox.filter(m => !m.sent).length;
  res.json({
    status: 'online',
    service: 'Banu Saeed Hospital WhatsApp API',
    uptime: Math.floor(process.uptime()) + 's',
    pendingMessages: pending
  });
});

// ─── Status ──────────────────────────────────────────────────────────────────

app.get('/status', (req, res) => {
  const outbox = readOutbox();
  const pending = outbox.filter(m => !m.sent).length;
  const sent = outbox.filter(m => m.sent).length;
  res.json({
    online: true,
    botRunning: botProcess ? !botProcess.killed : false,
    whatsappConnected: whatsappConnected,
    senderConnected: senderConnected,
    pendingMessages: pending,
    sentMessages: sent,
    adminNumber: ADMIN_NUMBER,
    uptime: Math.floor(process.uptime()) + 's',
    recentLogs: botLogs.slice(-10)
  });
});

// ─── Send Message (queues it for the bot to send) ────────────────────────────

app.post('/send', authMiddleware, (req, res) => {
  try {
    const { message, to } = req.body;

    if (!message) {
      return res.status(400).json({ success: false, error: 'message is required' });
    }

    // Determine target number: "to" field or admin number
    const target = (to || ADMIN_NUMBER).replace(/[^0-9]/g, '');

    if (target.length < 7) {
      return res.status(400).json({ success: false, error: 'Invalid phone number' });
    }

    // Add to outbox queue
    const outbox = readOutbox();
    const entry = {
      id: Date.now().toString(36) + Math.random().toString(36).substr(2, 5),
      to: target,
      message: message,
      sent: false,
      queuedAt: new Date().toISOString(),
      sentAt: null,
      error: null
    };
    outbox.push(entry);

    // Keep outbox manageable (max 200 entries, remove old sent ones)
    const cleaned = outbox.filter(m => !m.sent || (Date.now() - new Date(m.sentAt).getTime() < 3600000));
    writeOutbox(cleaned.length > 200 ? cleaned.slice(-200) : cleaned);

    console.log(`[QUEUE] Message queued for +${target} (${entry.id})`);
    res.json({
      success: true,
      message: `Message queued for delivery to +${target}`,
      id: entry.id
    });
  } catch (err) {
    console.error('[SEND ERROR]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Pair endpoint (for admin page compatibility) ────────────────────────────

app.post('/pair', authMiddleware, (req, res) => {
  res.json({
    success: true,
    message: 'To link WhatsApp, send ".pair 923299931199" to the bot in WhatsApp. The bot will generate a linking code.'
  });
});

// ─── Debug endpoint (shows bot logs for troubleshooting) ─────────────────────

app.get('/debug', (req, res) => {
  res.json({
    online: true,
    botRunning: botProcess ? !botProcess.killed : false,
    whatsappConnected,
    senderConnected,
    uptime: Math.floor(process.uptime()) + 's',
    nodeVersion: process.version,
    env: {
      PORT: process.env.PORT || '1000 (default)',
      SESSION_ID: process.env.SESSION_ID ? 'SET (' + process.env.SESSION_ID.substring(0, 8) + '...)' : 'NOT SET',
      API_SECRET: process.env.API_SECRET ? 'SET' : 'NOT SET (using default)',
      ADMIN_NUMBER: process.env.ADMIN_NUMBER || '923299931199 (default)',
    },
    recentLogs: botLogs.slice(-20)
  });
});

// ─── Start Express Server ────────────────────────────────────────────────────

let botProcess = null;

app.listen(PORT, () => {
  console.log('═══════════════════════════════════════════════');
  console.log('  BANU SAEED HOSPITAL - WhatsApp API Server');
  console.log('═══════════════════════════════════════════════');
  console.log(`  API Server listening on port ${PORT}`);
  console.log(`  Admin Number: +${ADMIN_NUMBER}`);
  console.log('═══════════════════════════════════════════════');
  console.log('');

  // Start the obfuscated WhatsApp bot as a child process
  startBot();

  // Start direct Baileys sender (processes outbox every 20 seconds)
  setTimeout(() => startDirectSender(), 30000); // wait 30s for bot to connect first
});

// ─── Bot Process Management ──────────────────────────────────────────────────

const CONNECTED_KEYWORDS = [
  'connection open', 'connection: open', 'connected', 'logged in',
  'connection resumed', 'auth complete', 'session loaded',
  'bot started', 'queen riam', 'ready', 'online'
];
const DISCONNECTED_KEYWORDS = [
  'connection closed', 'connection lost', 'disconnected',
  'logged out', 'session expired', 'invalid session',
  'waiting for', 'scan qr', 'pairing code'
];

function parseBotOutput(text) {
  const lower = text.toLowerCase();
  if (CONNECTED_KEYWORDS.some(kw => lower.includes(kw))) {
    if (!whatsappConnected) {
      whatsappConnected = true;
      console.log('[STATUS] WhatsApp CONNECTED detected');
    }
  }
  if (DISCONNECTED_KEYWORDS.some(kw => lower.includes(kw))) {
    if (whatsappConnected) {
      whatsappConnected = false;
      console.log('[STATUS] WhatsApp DISCONNECTED detected');
    }
  }
  botLogs.push(text.substring(0, 200));
  if (botLogs.length > 50) botLogs.shift();
}

let restartCount = 0;

function startBot() {
  console.log(`[BOT] Starting WhatsApp bot (index.js)... (attempt ${restartCount + 1})`);
  parseBotOutput('Starting bot process...');
  
  botProcess = spawn('node', ['index.js'], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env }
  });

  botProcess.stdout.on('data', (data) => {
    const lines = data.toString().split('\n').filter(l => l.trim());
    lines.forEach(line => {
      console.log('[BOT]', line);
      parseBotOutput(line);
    });
  });

  botProcess.stderr.on('data', (data) => {
    const lines = data.toString().split('\n').filter(l => l.trim());
    lines.forEach(line => {
      console.error('[BOT ERR]', line);
      parseBotOutput(line);
    });
  });

  botProcess.on('exit', (code) => {
    restartCount++;
    const delay = restartCount > 10 ? 30000 : 5000;
    console.log(`[BOT] Process exited with code ${code} (restart #${restartCount}). Retrying in ${delay / 1000}s...`);
    parseBotOutput(`Bot exited with code ${code}. Restarting...`);
    whatsappConnected = false;
    botProcess = null;
    setTimeout(startBot, delay);
  });

  botProcess.on('error', (err) => {
    restartCount++;
    const delay = restartCount > 10 ? 30000 : 5000;
    console.error(`[BOT] Failed to start: ${err.message} (restart #${restartCount})`);
    parseBotOutput(`Bot start failed: ${err.message}`);
    whatsappConnected = false;
    botProcess = null;
    setTimeout(startBot, delay);
  });
}

// ─── Direct Baileys Sender (bypasses bot's broken command system) ────────────

async function startDirectSender() {
  console.log('[SENDER] Initializing direct Baileys sender...');

  // Check if session exists
  if (!fs.existsSync(SESSION_PATH) || fs.readdirSync(SESSION_PATH).length === 0) {
    console.log('[SENDER] No session data found yet. Will retry in 60s...');
    setTimeout(startDirectSender, 60000);
    return;
  }

  try {
    const baileys = require('@whiskeysockets/baileys');
    const useMultiFileAuthState = baileys.useMultiFileAuthState;
    const DisconnectReason = baileys.DisconnectReason;
    const pino = require('pino');

    // Use a COPY of the session to avoid conflicts with the bot
    const senderSessionPath = path.join(__dirname, 'data', 'sender-session');
    
    // Copy session files from bot's session to sender's session
    function syncSession() {
      try {
        if (!fs.existsSync(SESSION_PATH)) return false;
        if (!fs.existsSync(senderSessionPath)) {
          fs.mkdirSync(senderSessionPath, { recursive: true });
        }
        const files = fs.readdirSync(SESSION_PATH);
        for (const file of files) {
          const src = path.join(SESSION_PATH, file);
          const dst = path.join(senderSessionPath, file);
          if (fs.statSync(src).isFile()) {
            fs.copyFileSync(src, dst);
          }
        }
        return true;
      } catch (err) {
        console.error('[SENDER] Session sync error:', err.message);
        return false;
      }
    }

    async function connectSender() {
      if (senderConnected || senderBusy) return;
      
      // Sync latest session data from bot
      if (!syncSession()) {
        console.log('[SENDER] Could not sync session. Retrying in 60s...');
        setTimeout(connectSender, 60000);
        return;
      }

      senderBusy = true;
      console.log('[SENDER] Connecting direct Baileys sender...');

      try {
        const { state, saveCreds } = await useMultiFileAuthState(senderSessionPath);

        // Try to get version, fallback to default
        let version = [2, 3000, 1015901307];
        try {
          if (typeof baileys.fetchLatestBaileysVersion === 'function') {
            const v = await baileys.fetchLatestBaileysVersion();
            version = v.version || version;
          }
        } catch (_) {}

        senderSock = baileys.default({
          version,
          auth: state,
          logger: pino({ level: 'silent' }),
          printQRInTerminal: false,
          syncFullHistory: false,
          generateHighQualityLinkPreview: false,
        });

        senderSock.ev.on('creds.update', saveCreds);

        senderSock.ev.on('connection.update', async (update) => {
          const { connection, lastDisconnect } = update;
          
          if (connection === 'open') {
            senderConnected = true;
            senderBusy = false;
            console.log('[SENDER] Direct sender CONNECTED');
            parseBotOutput('Direct sender connected');
            
            // Process pending messages immediately
            await processPendingMessages();
          }
          
          if (connection === 'close') {
            senderConnected = false;
            senderSock = null;
            const reason = lastDisconnect?.error?.output?.statusCode;
            
            if (reason !== DisconnectReason.loggedOut) {
              console.log('[SENDER] Disconnected (code ' + reason + '). Reconnecting in 15s...');
              setTimeout(connectSender, 15000);
            } else {
              console.log('[SENDER] Session logged out. Need new pairing.');
              parseBotOutput('Direct sender session logged out');
            }
          }
        });

      } catch (err) {
        senderBusy = false;
        senderConnected = false;
        console.error('[SENDER] Connection error:', err.message);
        setTimeout(connectSender, 30000);
      }
    }

    async function processPendingMessages() {
      if (!senderSock || !senderConnected) return;

      const outbox = readOutbox();
      const pending = outbox.filter(m => !m.sent);

      if (pending.length === 0) return;

      console.log('[SENDER] Processing ' + pending.length + ' pending message(s)...');
      let sent = 0;
      let failed = 0;

      for (const entry of pending) {
        try {
          const target = entry.to.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
          await senderSock.sendMessage(target, { text: entry.message });
          entry.sent = true;
          entry.sentAt = new Date().toISOString();
          entry.error = null;
          sent++;
          console.log('[SENDER] Sent to +' + entry.to + ' (' + entry.id + ')');
        } catch (err) {
          entry.error = err.message;
          failed++;
          console.error('[SENDER] Failed to +' + entry.to + ': ' + err.message);
        }
      }

      // Update outbox
      const cleaned = outbox.filter(m => {
        if (!m.sent) return true;
        return (Date.now() - new Date(m.sentAt).getTime()) < 3600000;
      });
      writeOutbox(cleaned.length > 200 ? cleaned.slice(-200) : cleaned);

      if (sent > 0) {
        console.log('[SENDER] Batch complete: ' + sent + ' sent, ' + failed + ' failed');
        parseBotOutput('Direct sender processed ' + sent + ' messages');
      }
    }

    // Initial connection
    await connectSender();

    // Periodic queue processing (every 20 seconds)
    setInterval(async () => {
      if (senderConnected && senderSock) {
        await processPendingMessages();
      }
    }, 20000);

  } catch (err) {
    console.error('[SENDER] Failed to initialize:', err.message);
    console.log('[SENDER] Will retry in 60s...');
    setTimeout(startDirectSender, 60000);
  }
}

// ─── Graceful Shutdown ───────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  console.log('Received SIGTERM. Shutting down...');
  if (botProcess) botProcess.kill('SIGTERM');
  if (senderSock) {
    try { senderSock.end(); } catch {}
  }
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('Received SIGINT. Shutting down...');
  if (botProcess) botProcess.kill('SIGTERM');
  if (senderSock) {
    try { senderSock.end(); } catch {}
  }
  process.exit(0);
});

// Prevent crashes from unhandled errors
process.on('uncaughtException', (err) => {
  console.error('[SERVER] Uncaught exception:', err.message);
  parseBotOutput(`Uncaught exception: ${err.message}`);
});

process.on('unhandledRejection', (reason) => {
  console.error('[SERVER] Unhandled rejection:', reason);
  parseBotOutput(`Unhandled rejection: ${reason}`);
});
