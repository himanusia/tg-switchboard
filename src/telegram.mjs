import fs from 'node:fs';
import path from 'node:path';

export class TelegramClient {
  constructor({ token, chatId, baseUrl = 'https://api.telegram.org' }) {
    this.token = token;
    this.chatId = chatId ? String(chatId) : '';
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  async api(method, body = {}) {
    const res = await fetch(`${this.baseUrl}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  async getUpdates({ offset = 0, timeout = 20, allowed_updates = ['message', 'callback_query'] } = {}) {
    return this.api('getUpdates', { offset, timeout, allowed_updates });
  }

  async sendMessage(text, { chatId = this.chatId, threadId = null, replyMarkup = null, parseMode = null } = {}) {
    const raw = String(text ?? '');
    const chunks = [];
    for (let i = 0; i < raw.length; i += 3800) {
      chunks.push(raw.slice(i, i + 3800));
    }
    if (chunks.length === 0) chunks.push('(empty)');

    let last = null;
    for (let i = 0; i < chunks.length; i++) {
      const payload = { chat_id: chatId, text: chunks[i] };
      if (threadId) payload.message_thread_id = Number(threadId);
      if (parseMode) payload.parse_mode = parseMode;
      if (replyMarkup && i === chunks.length - 1) payload.reply_markup = replyMarkup;
      last = await this.api('sendMessage', payload);
    }
    return last;
  }

  async answerCallbackQuery(callbackQueryId, text = '') {
    return this.api('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text,
    });
  }

  async editMessageText(messageId, text, { chatId = this.chatId, parseMode = null, replyMarkup = null } = {}) {
    const payload = { chat_id: chatId, message_id: messageId, text: String(text) };
    if (parseMode) payload.parse_mode = parseMode;
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return this.api('editMessageText', payload);
  }

  async editReplyMarkup(messageId, replyMarkup, { chatId = this.chatId } = {}) {
    return this.api('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup });
  }

  /** Removes a message of the bot. Telegram refuses after 48 hours: then it shrinks to `fallback`, without buttons. */
  async removeMessage(messageId, { chatId = this.chatId, fallback = '✅' } = {}) {
    const res = await this.api('deleteMessage', { chat_id: chatId, message_id: messageId });
    if (res.ok || /not found/i.test(res.description || '')) return res;
    return this.editMessageText(messageId, fallback, { chatId });
  }

  async createForumTopic(name, chatId = this.chatId) {
    return this.api('createForumTopic', { chat_id: chatId, name });
  }
}

export function loadTopicsMap(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {}
  return {};
}

export function saveTopicsMap(filePath, map) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(map, null, 2));
  } catch {}
}

export function lookupTopicId(map, topicName) {
  if (!topicName || !map) return null;
  if (map[topicName]) return Number(map[topicName]);
  const lower = topicName.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return Number(v);
  }
  return null;
}

export function escapeHtml(str) {
  return String(str ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
}
