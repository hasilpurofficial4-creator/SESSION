/**
 * Banu Saeed Hospital - WhatsApp API Server
 * 
 * This is the main entry point for Railway deployment.
 * It runs:
 *   1. Express HTTP API on process.env.PORT (for Vercel frontend to call)
 *   2. The obfuscated WhatsApp bot (index.js) as a child process
 * 
 * The API writes outgoing messages to data/outbox.json.
 * The bot's ".sendoutbox" command processes the queue and sends via WhatsApp.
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
let botLogs = []; // last 50 log lines for diagnostics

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
  // The obfuscated bot already has a .pair command.
  // This endpoint tells the user to use that instead.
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
  console.log('  🏥 BANU SAEED HOSPITAL - WhatsApp API Server');
  console.log('═══════════════════════════════════════════════');
  console.log(`  📡 API Server listening on port ${PORT}`);
  console.log(`  🔑 Admin Number: +${ADMIN_NUMBER}`);
  console.log('═══════════════════════════════════════════════');
  console.log('');

  // Start the obfuscated WhatsApp bot as a child process
  startBot();
});

// Keywords that indicate WhatsApp is connected (Baileys output patterns)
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
      console.log('[STATUS] ✅ WhatsApp CONNECTED detected');
    }
  }
  if (DISCONNECTED_KEYWORDS.some(kw => lower.includes(kw))) {
    if (whatsappConnected) {
      whatsappConnected = false;
      console.log('[STATUS] ❌ WhatsApp DISCONNECTED detected');
    }
  }
  // Store last 50 log lines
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
    const delay = restartCount > 10 ? 30000 : 5000; // Slow down after many crashes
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

// ─── Graceful Shutdown ───────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  console.log('Received SIGTERM. Shutting down...');
  if (botProcess) botProcess.kill('SIGTERM');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('Received SIGINT. Shutting down...');
  if (botProcess) botProcess.kill('SIGTERM');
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
