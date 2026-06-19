/**
 * SendOutbox Command
 * 
 * Processes the message queue in data/outbox.json and sends
 * pending messages via the bot's WhatsApp connection.
 * 
 * Usage:
 *   .sendoutbox        - Process queue once
 *   .sendoutbox auto   - Start auto-processing every 15 seconds
 *   .sendoutbox stop   - Stop auto-processing
 *   .sendoutbox status - Show queue status
 */

const fs = require('fs');
const path = require('path');

const OUTBOX_PATH = path.join(__dirname, '..', 'data', 'outbox.json');
const ADMIN_NUMBER = process.env.ADMIN_NUMBER || '923299931199';

let autoInterval = null;

function readOutbox() {
  try {
    if (!fs.existsSync(OUTBOX_PATH)) return [];
    return JSON.parse(fs.readFileSync(OUTBOX_PATH, 'utf8'));
  } catch {
    return [];
  }
}

function writeOutbox(data) {
  try {
    fs.writeFileSync(OUTBOX_PATH, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('[OUTBOX] Write error:', err.message);
  }
}

async function processQueue(sock) {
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
      console.log(`[OUTBOX] Sent to +${entry.to} (${entry.id})`);
    } catch (err) {
      entry.error = err.message;
      failed++;
      console.error(`[OUTBOX] Failed to send to +${entry.to}: ${err.message}`);
    }
  }

  // Clean old sent messages (older than 1 hour)
  const cleaned = outbox.filter(m => {
    if (!m.sent) return true;
    return (Date.now() - new Date(m.sentAt).getTime()) < 3600000;
  });

  writeOutbox(cleaned);
  return { processed, failed };
}

// Bot passes (sock, chatId, message, match) where match is the text after the command
async function sendOutboxCommand(sock, chatId, message, match) {
  const subCommand = (match || '').trim().toLowerCase();

  try {
    // Status
    if (subCommand === 'status') {
      const outbox = readOutbox();
      const pending = outbox.filter(m => !m.sent).length;
      const sent = outbox.filter(m => m.sent).length;
      const autoStatus = autoInterval ? 'Running (every 15s)' : 'Stopped';

      await sock.sendMessage(chatId, {
        text: [
          '*BANU SAEED HOSPITAL*',
          '━━━━━━━━━━━━━━━━━━━',
          '*MESSAGE QUEUE STATUS*',
          '',
          `Pending: *${pending}*`,
          `Sent (recent): *${sent}*`,
          `Auto-send: ${autoStatus}`,
          '',
          '*Commands:*',
          '.sendoutbox - Process queue now',
          '.sendoutbox auto - Auto-send every 15s',
          '.sendoutbox stop - Stop auto-send',
          '━━━━━━━━━━━━━━━━━━━',
        ].join('\n')
      });
      return;
    }

    // Start auto-processing
    if (subCommand === 'auto') {
      if (autoInterval) {
        await sock.sendMessage(chatId, { text: 'Auto-send is already running!' });
        return;
      }

      autoInterval = setInterval(async () => {
        try {
          const result = await processQueue(sock);
          if (result.processed > 0) {
            console.log(`[AUTO-OUTBOX] Processed ${result.processed} messages, ${result.failed} failed`);
          }
        } catch (err) {
          console.error('[AUTO-OUTBOX] Error:', err.message);
        }
      }, 15000);

      // Also process immediately
      const result = await processQueue(sock);

      await sock.sendMessage(chatId, {
        text: [
          '*BANU SAEED HOSPITAL*',
          '━━━━━━━━━━━━━━━━━━━',
          '*AUTO-SEND ENABLED*',
          '',
          `Processed now: *${result.processed}* sent, *${result.failed}* failed`,
          'Will auto-check every *15 seconds*',
          '',
          'Use .sendoutbox stop to disable',
          '━━━━━━━━━━━━━━━━━━━',
        ].join('\n')
      });
      return;
    }

    // Stop auto-processing
    if (subCommand === 'stop') {
      if (autoInterval) {
        clearInterval(autoInterval);
        autoInterval = null;
        await sock.sendMessage(chatId, { text: 'Auto-send *stopped*.' });
      } else {
        await sock.sendMessage(chatId, { text: 'Auto-send is not running.' });
      }
      return;
    }

    // Default: process queue once
    const result = await processQueue(sock);
    const outbox = readOutbox();
    const pending = outbox.filter(m => !m.sent).length;

    await sock.sendMessage(chatId, {
      text: [
        '*BANU SAEED HOSPITAL*',
        '━━━━━━━━━━━━━━━━━━━',
        '*QUEUE PROCESSED*',
        '',
        `Sent: *${result.processed}*`,
        `Failed: *${result.failed}*`,
        `Still pending: *${pending}*`,
        '',
        'Use .sendoutbox auto for automatic sending',
        '━━━━━━━━━━━━━━━━━━━',
      ].join('\n')
    });

  } catch (error) {
    console.error('Error in sendoutbox command:', error);
    await sock.sendMessage(chatId, { text: `Error: ${error.message}` });
  }
}

module.exports = sendOutboxCommand;
