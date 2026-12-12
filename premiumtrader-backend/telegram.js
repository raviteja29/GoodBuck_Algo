// Telegram delivery for alerts: send messages with a "Turn off" button, and
// long-poll the bot for button presses and a couple of commands.
//
// Setup (once): create a bot with @BotFather, paste its token in the Alerts
// page, send /start to the bot, then press "Detect chat" in the app.
// TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID env vars, when set, override the saved values.
//
// Only one process may poll a bot at a time: if the app runs locally AND on
// Render with the same bot, Telegram answers 409 to one of them.

import process from 'node:process';
import { getMeta, setMeta } from './db/index.js';

const KEY = 'telegram';
const SEEN_KEY = 'telegram_seen_chat';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Saved settings with env overrides applied. */
export function telegramConfig(db) {
  const saved = getMeta(db, KEY) || {};
  return {
    botToken: process.env.TELEGRAM_BOT_TOKEN || saved.botToken || '',
    chatId: process.env.TELEGRAM_CHAT_ID || saved.chatId || '',
    fromEnv: !!process.env.TELEGRAM_BOT_TOKEN,
  };
}

export function saveTelegramConfig(db, { botToken, chatId }) {
  const saved = getMeta(db, KEY) || {};
  const next = { ...saved };
  if (botToken !== undefined) next.botToken = String(botToken).trim();
  if (chatId !== undefined) next.chatId = String(chatId).trim();
  setMeta(db, KEY, next);
  return telegramConfig(db);
}

/** Safe for the UI: never returns the token itself. */
export function publicTelegramConfig(db) {
  const c = telegramConfig(db);
  return {
    configured: !!(c.botToken && c.chatId),
    botTokenSet: !!c.botToken,
    botTokenHint: c.botToken ? `…${c.botToken.slice(-4)}` : null,
    chatId: c.chatId || null,
    fromEnv: c.fromEnv,
    seenChat: getMeta(db, SEEN_KEY),
  };
}

export async function tgCall(botToken, method, body, { timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    const err = new Error(data.description || `Telegram ${method} failed (${res.status})`);
    err.status = data.error_code || res.status;
    throw err;
  }
  return data.result;
}

/**
 * @param {object} db
 * @param {object} hooks
 *   onTurnOff(alertId) => Promise<string|null>   button press; returns a confirmation line
 *   onOffAll() => Promise<string>                /off command
 *   onStatus() => Promise<string>                /status command
 */
export function createTelegram(db, { onTurnOff, onOffAll, onStatus, onTradeAction, log = console, fetchImpl } = {}) {
  let running = false;
  let offset = 0;

  /** buttons: [[{ text, callback_data }]] rows, e.g. "Place 300W spread" on a trade alert. */
  async function send(text, { alertId = null, silent = false, buttons = null } = {}) {
    const { botToken, chatId } = telegramConfig(db);
    if (!botToken || !chatId) throw new Error('Telegram is not set up');
    const body = { chat_id: chatId, text, parse_mode: 'HTML', disable_notification: silent, link_preview_options: { is_disabled: true } };
    if (alertId) body.reply_markup = { inline_keyboard: [[{ text: 'Turn off this alert', callback_data: `off:${alertId}` }]] };
    if (buttons?.length) body.reply_markup = { inline_keyboard: buttons };
    return tgCall(botToken, 'sendMessage', body, { fetchImpl });
  }

  async function handleUpdate(u, { botToken, chatId }) {
    const msg = u.message;
    if (msg?.chat) {
      setMeta(db, SEEN_KEY, {
        id: String(msg.chat.id),
        name: [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || msg.chat.title || msg.chat.username || '',
        at: Date.now(),
      });
      if (String(msg.chat.id) !== String(chatId)) return;
      const cmd = (msg.text || '').trim().split(/\s|@/)[0].toLowerCase();
      let reply = null;
      if (cmd === '/off') reply = await onOffAll?.();
      else if (cmd === '/status') reply = await onStatus?.();
      else if (cmd === '/start' || cmd === '/help') reply = 'GoodBuck alerts are connected.\n/status - list alerts\n/off - turn off every ringing alert';
      if (reply) await tgCall(botToken, 'sendMessage', { chat_id: chatId, text: reply, parse_mode: 'HTML' }, { fetchImpl });
      return;
    }
    const cb = u.callback_query;
    if (cb) {
      const fromChat = String(cb.message?.chat?.id ?? '');
      let answer = 'Not allowed';
      if (fromChat === String(chatId) && cb.data?.startsWith('tr:')) {
        answer = (await onTradeAction?.(cb.data).catch((e) => e.message)) || 'Not found';
        await tgCall(botToken, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }, { fetchImpl }).catch(() => {});
      } else if (fromChat === String(chatId) && cb.data?.startsWith('off:')) {
        answer = (await onTurnOff?.(cb.data.slice(4))) || 'Alert not found';
        // Drop the button from the message that was pressed.
        await tgCall(botToken, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }, { fetchImpl }).catch(() => {});
      }
      await tgCall(botToken, 'answerCallbackQuery', { callback_query_id: cb.id, text: answer }, { fetchImpl }).catch(() => {});
    }
  }

  /** One getUpdates round; exported for tests. */
  async function pollOnce(timeout = 25) {
    const cfg = telegramConfig(db);
    if (!cfg.botToken) return 0;
    const updates = await tgCall(cfg.botToken, 'getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query'] }, { timeoutMs: (timeout + 10) * 1000, fetchImpl });
    for (const u of updates) {
      offset = Math.max(offset, u.update_id + 1);
      try { await handleUpdate(u, cfg); } catch (e) { log.warn?.(`[TELEGRAM] update failed: ${e.message}`); }
    }
    return updates.length;
  }

  async function loop() {
    let lastErr = '';
    while (running) {
      if (!telegramConfig(db).botToken) { await sleep(15000); continue; }
      try {
        await pollOnce();
        lastErr = '';
      } catch (e) {
        if (e.message !== lastErr) log.warn?.(`[TELEGRAM] polling: ${e.message}${e.status === 409 ? ' (another copy of the app is polling this bot)' : ''}`);
        lastErr = e.message;
        await sleep(e.status === 409 ? 30000 : 10000);
      }
    }
  }

  return {
    send,
    pollOnce,
    start() { if (!running) { running = true; loop(); } },
    stop() { running = false; },
  };
}
