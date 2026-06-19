/**
 * Banu Saeed Hospital - WhatsApp API Server
 * 
 * This is the main entry point for Railway deployment.
 * It runs:
 *   1. Express HTTP API on process.env.PORT (for Vercel frontend to call)
 *   2. The obfuscated WhatsApp bot (index.js) as a child process
 *   3. A direct Baileys sender that processes outbox when the bot is paused
 *      (bot is briefly stopped, sender processes queue, bot is restarted)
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

// Track WhatsApp connection state from bot stdout
let whatsappConnected = false;
let botLogs = [];
let senderLogs = [];

// Direct Baileys sender state
let senderActive = false;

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

function logSender(msg) {
  console.log('[SENDER]', msg);
  senderLogs.push(msg.substring(0, 200));
  if (senderLogs.length > 30) senderLogs.shift();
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
    senderActive: senderActive,
    pendingMessages: pending,
    sentMessages: sent,
    adminNumber: ADMIN_NUMBER,
    uptime: Math.floor(process.uptime()) + 's',
    recentLogs: botLogs.slice(-10)
  });
});

// ─── Send Message (queues it for delivery) ──────────────────────────────────

app.post('/send', authMiddleware, (req, res) => {
  try {
    const { message, to } = req.body;

    if (!message) {
      return res.status(400).json({ success: false, error: 'message is required' });
    }

    const target = (to || ADMIN_NUMBER).replace(/[^0-9]/g, '');

    if (target.length < 7) {
      return res.status(400).json({ success: false, error: 'Invalid phone number' });
    }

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

    const cleaned = outbox.filter(m => !m.sent || (Date.now() - new Date(m.sentAt).getTime() < 3600000));
    writeOutbox(cleaned.length > 200 ? cleaned.slice(-200) : cleaned);

    console.log('[QUEUE] Message queued for +' + target + ' (' + entry.id + ')');
    res.json({
      success: true,
      message: 'Message queued for delivery to +' + target,
      id: entry.id
    });
  } catch (err) {
    console.error('[SEND ERROR]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Pair endpoint ──────────────────────────────────────────────────────────

app.post('/pair', authMiddleware, (req, res) => {
  res.json({
    success: true,
    message: 'To link WhatsApp, send ".pair 923299931199" to the bot in WhatsApp.'
  });
});

// ─── Debug endpoint ──────────────────────────────────────────────────────────

app.get('/debug', (req, res) => {
  res.json({
    online: true,
    botRunning: botProcess ? !botProcess.killed : false,
    whatsappConnected,
    senderActive,
    uptime: Math.floor(process.uptime()) + 's',
    nodeVersion: process.version,
    env: {
      PORT: process.env.PORT || '1000 (default)',
      SESSION_ID: process.env.SESSION_ID ? 'SET (' + process.env.SESSION_ID.substring(0, 8) + '...)' : 'NOT SET',
      API_SECRET: process.env.API_SECRET ? 'SET' : 'NOT SET (using default)',
      ADMIN_NUMBER: process.env.ADMIN_NUMBER || '923299931199 (default)',
    },
    recentLogs: botLogs.slice(-20),
    senderLogs: senderLogs.slice(-10)
  });
});

// ─── Start Express Server ────────────────────────────────────────────────────

let botProcess = null;
let senderTimer = null;

app.listen(PORT, () => {
  console.log('═══════════════════════════════════════════════');
  console.log('  BANU SAEED HOSPITAL - WhatsApp API Server');
  console.log('═══════════════════════════════════════════════');
  console.log('  API Server listening on port ' + PORT);
  console.log('  Admin Number: +' + ADMIN_NUMBER);
  console.log('═══════════════════════════════════════════════');
  console.log('');

  startBot();
  // Start the sender cycle: every 60 seconds, briefly pause bot to send messages
  senderTimer = setInterval(runSenderCycle, 60000);
  // First cycle after 90 seconds (give bot time to fully connect)
  setTimeout(runSenderCycle, 90000);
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
let botManuallyStopped = false;

function startBot() {
  botManuallyStopped = false;
  console.log('[BOT] Starting WhatsApp bot (index.js)... (attempt ' + (restartCount + 1) + ')');
  parseBotOutput('Starting bot process...');
  
  // Override PORT for the bot to prevent conflict with our Express server
  // The bot's obfuscated code also starts Express on process.env.PORT
  const botEnv = { ...process.env, PORT: '3001' };
  
  botProcess = spawn('node', ['index.js'], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: botEnv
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
    if (botManuallyStopped) {
      console.log('[BOT] Bot stopped manually for sender cycle.');
      return; // Don't auto-restart during sender cycle
    }
    restartCount++;
    const delay = restartCount > 10 ? 30000 : 5000;
    console.log('[BOT] Process exited with code ' + code + ' (restart #' + restartCount + '). Retrying in ' + (delay / 1000) + 's...');
    parseBotOutput('Bot exited with code ' + code + '. Restarting...');
    whatsappConnected = false;
    botProcess = null;
    setTimeout(startBot, delay);
  });

  botProcess.on('error', (err) => {
    restartCount++;
    const delay = restartCount > 10 ? 30000 : 5000;
    console.error('[BOT] Failed to start: ' + err.message + ' (restart #' + restartCount + ')');
    parseBotOutput('Bot start failed: ' + err.message);
    whatsappConnected = false;
    botProcess = null;
    setTimeout(startBot, delay);
  });
}

// ─── Sender Cycle: Stop bot → Connect sender → Send messages → Restart bot ───

async function runSenderCycle() {
  const outbox = readOutbox();
  const pending = outbox.filter(m => !m.sent);

  if (pending.length === 0) {
    logSender('No pending messages. Skipping cycle.');
    return;
  }

  if (senderActive) {
    logSender('Sender already active. Skipping cycle.');
    return;
  }

  senderActive = true;
  logSender('Starting sender cycle (' + pending.length + ' pending)...');

  try {
    // Step 1: Stop the bot gracefully
    logSender('Stopping bot gracefully...');
    botManuallyStopped = true;
    if (botProcess && !botProcess.killed) {
      // Send SIGINT for graceful shutdown (preserves session)
      botProcess.kill('SIGINT');
      // Wait for process to exit cleanly
      await new Promise(resolve => setTimeout(resolve, 5000));
      // Force kill only if still running
      if (botProcess && !botProcess.killed) {
        logSender('Bot still running, sending SIGTERM...');
        botProcess.kill('SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
    botProcess = null;
    whatsappConnected = false;

    // Step 2: Find session folder
    const sessionDir = findSessionDir();
    if (!sessionDir) {
      logSender('ERROR: No session directory found!');
      restartBot();
      senderActive = false;
      return;
    }
    logSender('Session found at: ' + sessionDir);

    // Step 3: Create Baileys sender and connect
    await runBaileysSender(sessionDir, pending);

  } catch (err) {
    logSender('ERROR: ' + err.message);
  }

  // Step 4: Restart bot
  restartBot();
  senderActive = false;
  logSender('Sender cycle complete.');
}

function findSessionDir() {
  // Check multiple possible session locations
  const candidates = [
    path.join(__dirname, 'database', 'sessions'),
    path.join(__dirname, 'session'),
    path.join(__dirname, 'auth'),
    path.join(__dirname, 'auth_info_baileys'),
  ];

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir);
        if (files.length > 0) {
          return dir;
        }
      }
    } catch (_) {}
  }

  // Search recursively in common parent dirs
  const searchDirs = [__dirname, path.join(__dirname, 'database')];
  for (const parent of searchDirs) {
    try {
      if (!fs.existsSync(parent)) continue;
      const entries = fs.readdirSync(parent, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && (entry.name.includes('session') || entry.name.includes('auth'))) {
          const fullDir = path.join(parent, entry.name);
          const files = fs.readdirSync(fullDir);
          if (files.some(f => f.includes('creds') || f.includes('app-state'))) {
            return fullDir;
          }
        }
      }
    } catch (_) {}
  }

  return null;
}

async function runBaileysSender(sessionDir, pending) {
  logSender('Connecting Baileys sender...');

  try {
    const baileys = require('@whiskeysockets/baileys');
    const useMultiFileAuthState = baileys.useMultiFileAuthState;
    const pino = require('pino');

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    let version = [2, 3000, 1015901307];
    try {
      if (typeof baileys.fetchLatestBaileysVersion === 'function') {
        const v = await baileys.fetchLatestBaileysVersion();
        version = v.version || version;
      }
    } catch (_) {}

    const sock = baileys.default({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    });

    // Wait for connection
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Connection timeout (30s)'));
      }, 30000);

      sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
          clearTimeout(timeout);
          resolve();
        }
        if (connection === 'close') {
          clearTimeout(timeout);
          const reason = lastDisconnect?.error?.output?.statusCode;
          reject(new Error('Connection closed (code: ' + reason + ')'));
        }
      });
    });

    logSender('Baileys sender connected! Sending ' + pending.length + ' messages...');

    // Send pending messages
    const outbox = readOutbox();
    let sent = 0;
    let failed = 0;

    for (const entry of outbox.filter(m => !m.sent)) {
      try {
        const target = entry.to.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
        await sock.sendMessage(target, { text: entry.message });
        entry.sent = true;
        entry.sentAt = new Date().toISOString();
        entry.error = null;
        sent++;
        logSender('Sent to +' + entry.to + ' (' + entry.id + ')');
      } catch (err) {
        entry.error = err.message;
        failed++;
        logSender('Failed to +' + entry.to + ': ' + err.message);
      }
    }

    // Save outbox
    const cleaned = outbox.filter(m => {
      if (!m.sent) return true;
      return (Date.now() - new Date(m.sentAt).getTime()) < 3600000;
    });
    writeOutbox(cleaned.length > 200 ? cleaned.slice(-200) : cleaned);

    logSender('Batch: ' + sent + ' sent, ' + failed + ' failed');

    // Save creds
    try {
      sock.ev.on('creds.update', saveCreds);
    } catch (_) {}

    // Disconnect sender
    try { sock.end(); } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 2000));

  } catch (err) {
    logSender('Baileys sender error: ' + err.message);
  }
}

function restartBot() {
  logSender('Restarting bot...');
  startBot();
}

// ─── Graceful Shutdown ───────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  console.log('Received SIGTERM. Shutting down...');
  if (senderTimer) clearInterval(senderTimer);
  if (botProcess) botProcess.kill('SIGTERM');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('Received SIGINT. Shutting down...');
  if (senderTimer) clearInterval(senderTimer);
  if (botProcess) botProcess.kill('SIGTERM');
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error('[SERVER] Uncaught exception:', err.message);
  parseBotOutput('Uncaught exception: ' + err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[SERVER] Unhandled rejection:', reason);
  parseBotOutput('Unhandled rejection: ' + reason);
});
