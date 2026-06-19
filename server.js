/**
 * Banu Saeed Hospital - WhatsApp API Server
 * 
 * Runs:
 *   1. Express HTTP API on process.env.PORT (for Vercel frontend)
 *   2. The obfuscated WhatsApp bot (index.js) as a child process
 *   3. Auto-clears invalid sessions and exposes QR for re-pairing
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

let whatsappConnected = false;
let botLogs = [];
let lastQrCode = null;
let sessionLoggedOut = false;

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
    whatsappConnected,
    sessionLoggedOut,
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
    whatsappConnected,
    sessionLoggedOut,
    pendingMessages: pending,
    sentMessages: sent,
    adminNumber: ADMIN_NUMBER,
    uptime: Math.floor(process.uptime()) + 's',
    recentLogs: botLogs.slice(-10)
  });
});

// ─── Send Message ────────────────────────────────────────────────────────────

app.post('/send', authMiddleware, (req, res) => {
  try {
    const { message, to } = req.body;
    if (!message) return res.status(400).json({ success: false, error: 'message is required' });

    const target = (to || ADMIN_NUMBER).replace(/[^0-9]/g, '');
    if (target.length < 7) return res.status(400).json({ success: false, error: 'Invalid phone number' });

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

    console.log('[QUEUE] Message queued for +' + target);
    res.json({ success: true, message: 'Message queued for delivery to +' + target, id: entry.id });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── QR Code endpoint (for re-pairing) ──────────────────────────────────────

app.get('/qrcode', (req, res) => {
  if (whatsappConnected) {
    return res.json({ status: 'connected', message: 'WhatsApp is already connected. No pairing needed.' });
  }
  if (lastQrCode) {
    return res.json({ status: 'waiting', qr: lastQrCode, message: 'Scan this QR code in WhatsApp > Linked Devices > Link a Device' });
  }
  res.json({ status: sessionLoggedOut ? 'logged_out' : 'no_qr', message: 'No QR code available yet. The bot may be starting up.' });
});

// ─── Clear session and restart (for re-pairing) ─────────────────────────────

app.post('/clear-session', authMiddleware, (req, res) => {
  try {
    // Clear all possible session directories
    const sessionDirs = [
      path.join(__dirname, 'session'),
      path.join(__dirname, 'database', 'sessions'),
      path.join(__dirname, 'auth_info_baileys'),
    ];
    
    let cleared = [];
    for (const dir of sessionDirs) {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir);
        for (const file of files) {
          const fp = path.join(dir, file);
          try { fs.unlinkSync(fp); } catch (_) {}
        }
        cleared.push(dir);
      }
    }

    sessionLoggedOut = false;
    lastQrCode = null;

    // Restart bot to generate new QR
    if (botProcess && !botProcess.killed) {
      botProcess.kill('SIGINT');
    }

    res.json({
      success: true,
      message: 'Session cleared. Bot will restart and generate a new QR code. Check /qrcode endpoint.',
      clearedDirs: cleared
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Pair endpoint ──────────────────────────────────────────────────────────

app.post('/pair', authMiddleware, (req, res) => {
  res.json({
    success: true,
    message: 'To link WhatsApp: 1) Call POST /clear-session to clear old session 2) Wait 30s 3) Check GET /qrcode for QR code 4) Scan in WhatsApp > Linked Devices'
  });
});

// ─── Debug endpoint ──────────────────────────────────────────────────────────

app.get('/debug', (req, res) => {
  res.json({
    online: true,
    botRunning: botProcess ? !botProcess.killed : false,
    whatsappConnected,
    sessionLoggedOut,
    uptime: Math.floor(process.uptime()) + 's',
    nodeVersion: process.version,
    env: {
      PORT: process.env.PORT || '1000 (default)',
      SESSION_ID: process.env.SESSION_ID ? 'SET (' + process.env.SESSION_ID.substring(0, 8) + '...)' : 'NOT SET',
      API_SECRET: process.env.API_SECRET ? 'SET' : 'NOT SET',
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
  console.log('  API listening on port ' + PORT);
  console.log('  Admin: +' + ADMIN_NUMBER);
  console.log('═══════════════════════════════════════════════');
  startBot();
});

// ─── Bot Process Management ──────────────────────────────────────────────────

const CONNECTED_KEYWORDS = [
  'connection open', 'connection: open', 'connected', 'logged in',
  'connection resumed', 'auth complete', 'session loaded',
  'bot started', 'queen riam', 'ready', 'online',
  'bot connected successfully'
];
const DISCONNECTED_KEYWORDS = [
  'connection closed', 'connection lost', 'disconnected',
  'logged out', 'session expired', 'invalid session',
  'waiting for', 'scan qr', 'pairing code'
];

function parseBotOutput(text) {
  const lower = text.toLowerCase();
  
  // Detect QR code in output (common patterns)
  if (text.includes('QR') || text.includes('qr') || text.includes('█') || text.match(/^[0-9A-F]{4}-[0-9A-F]{4}/i)) {
    lastQrCode = text;
    console.log('[QR] QR code detected in bot output');
  }

  // Detect pairing code
  if (text.match(/pairing code[:\s]*[0-9A-Z]{8}/i)) {
    console.log('[PAIR] Pairing code detected:', text);
    lastQrCode = text;
  }

  if (CONNECTED_KEYWORDS.some(kw => lower.includes(kw))) {
    if (!whatsappConnected) {
      whatsappConnected = true;
      sessionLoggedOut = false;
      console.log('[STATUS] WhatsApp CONNECTED');
    }
  }

  if (lower.includes('logged out') || lower.includes('401')) {
    if (!sessionLoggedOut) {
      sessionLoggedOut = true;
      whatsappConnected = false;
      console.log('[STATUS] Session LOGGED OUT - re-pairing needed');
    }
  }

  if (DISCONNECTED_KEYWORDS.some(kw => lower.includes(kw))) {
    if (whatsappConnected) {
      whatsappConnected = false;
      console.log('[STATUS] WhatsApp DISCONNECTED');
    }
  }

  botLogs.push(text.substring(0, 200));
  if (botLogs.length > 50) botLogs.shift();
}

let restartCount = 0;
let autoCleared = false;

function startBot() {
  console.log('[BOT] Starting WhatsApp bot... (attempt ' + (restartCount + 1) + ')');
  parseBotOutput('Starting bot process...');

  // If session was logged out, auto-clear it (once)
  if (sessionLoggedOut && !autoCleared) {
    autoCleared = true;
    console.log('[BOT] Auto-clearing invalid session...');
    const sessionDirs = [
      path.join(__dirname, 'session'),
      path.join(__dirname, 'database', 'sessions'),
    ];
    for (const dir of sessionDirs) {
      try {
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir);
          for (const file of files) {
            try { fs.unlinkSync(path.join(dir, file)); } catch (_) {}
          }
          console.log('[BOT] Cleared: ' + dir);
        }
      } catch (_) {}
    }
    sessionLoggedOut = false;
    lastQrCode = null;
  }

  // Override PORT for bot to prevent conflict with our Express server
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
    restartCount++;
    const delay = restartCount > 10 ? 30000 : 5000;
    console.log('[BOT] Exited with code ' + code + ' (restart #' + restartCount + ')');
    parseBotOutput('Bot exited with code ' + code + '. Restarting...');
    whatsappConnected = false;
    botProcess = null;
    setTimeout(startBot, delay);
  });

  botProcess.on('error', (err) => {
    restartCount++;
    const delay = restartCount > 10 ? 30000 : 5000;
    console.error('[BOT] Failed to start: ' + err.message);
    parseBotOutput('Bot start failed: ' + err.message);
    whatsappConnected = false;
    botProcess = null;
    setTimeout(startBot, delay);
  });
}

// ─── Graceful Shutdown ───────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  if (botProcess) botProcess.kill('SIGTERM');
  process.exit(0);
});

process.on('SIGINT', () => {
  if (botProcess) botProcess.kill('SIGTERM');
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error('[SERVER] Uncaught:', err.message);
  parseBotOutput('Uncaught exception: ' + err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[SERVER] Unhandled rejection:', reason);
  parseBotOutput('Unhandled rejection: ' + reason);
});
