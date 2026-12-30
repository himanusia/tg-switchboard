import { escapeHtml } from './telegram.mjs';

export function isAuthorized(telegramCfg, msgOrCb) {
  const chat = msgOrCb?.chat || msgOrCb?.message?.chat;
  const from = msgOrCb?.from;
  if (telegramCfg.chatId && chat && String(chat.id) === String(telegramCfg.chatId)) return true;
  if (from && telegramCfg.allowedUsers?.size > 0 && telegramCfg.allowedUsers.has(String(from.id))) return true;
  if (chat && chat.type === 'private' && (!telegramCfg.allowedUsers || telegramCfg.allowedUsers.size === 0)) return true;
  return false;
}

export class SwitchboardRouter {
  constructor({ config, telegram, state, saveState, adapters, bus = null, log = console.log }) {
    this.config = config;
    this.telegram = telegram;
    this.state = state;
    this.saveState = saveState;
    this.adapters = adapters;
    this.bus = bus;
    this.log = log;
    this.routes = [];
  }

  registerRoute(routeEntry) {
    const idx = this.routes.findIndex((r) => r.id === routeEntry.id);
    if (idx >= 0) this.routes[idx] = routeEntry;
    else this.routes.push(routeEntry);
  }

  listRoutes() {
    return this.routes.map((r) => ({
      id: r.id,
      topic: r.topic || null,
      threadId: r.threadId || null,
      adapter: r.adapterType,
      enabled: true,
    }));
  }

  resolveRouteForMessage(msg) {
    const text = String(msg.text || '').trim();
    const threadId = msg.message_thread_id ? Number(msg.message_thread_id) : null;
    const isDm = msg.chat?.type === 'private';

    const slashMatch = text.match(/^\/([a-zA-Z0-9_-]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
    if (slashMatch) {
      const cmd = slashMatch[1].toLowerCase();
      const rest = (slashMatch[2] || '').trim();
      const byPrefix = this.routes.find((r) => r.id.toLowerCase() === cmd);
      if (byPrefix) {
        return { route: byPrefix, text: rest, explicitPrefix: true };
      }
    }

    if (threadId) {
      const byThread = this.routes.find((r) => r.threadId && Number(r.threadId) === threadId);
      if (byThread) {
        return { route: byThread, text, explicitPrefix: false };
      }
    }

    if (isDm) {
      const def =
        this.routes.find((r) => r.id === this.config.defaultRoute) || this.routes[0] || null;
      if (def) return { route: def, text, explicitPrefix: false };
    }

    return { route: null, text, explicitPrefix: false };
  }

  async handleMessage(msg) {
    const text = String(msg.text || '').trim();
    if (!text) return;

    const chatId = msg.chat.id;
    const threadId = msg.message_thread_id ? Number(msg.message_thread_id) : null;
    const reply = (body, opts = {}) =>
      this.telegram.sendMessage(body, { chatId, threadId, ...opts });

    if (this.bus) {
      this.bus.publish('message', {
        chatId,
        threadId,
        from: msg.from ? { id: msg.from.id, username: msg.from.username } : null,
        text,
        date: msg.date,
      });
    }

    if (text === '/routes' || text === '/switchboard') {
      const lines = this.routes.map(
        (r) =>
          `• <b>${escapeHtml(r.id)}</b> (${escapeHtml(r.adapterType)}) → topik: <code>${escapeHtml(r.topic || '-')}</code>${r.threadId ? ` (#${r.threadId})` : ''}`
      );
      await reply(
        `🔀 <b>tg-switchboard</b>\n${lines.length ? lines.join('\n') : '(belum ada route aktif)'}\n\nGunakan <code>/&lt;route&gt; &lt;pesan&gt;</code> dari mana saja, atau langsung chat di topik masing-masing.`,
        { parseMode: 'HTML' }
      );
      return;
    }

    const { route, text: routedText, explicitPrefix } = this.resolveRouteForMessage(msg);
    if (!route) return;

    const ctx = {
      route,
      chatId,
      threadId,
      msg,
      text: routedText,
      rawText: text,
      explicitPrefix,
      reply,
      telegram: this.telegram,
      state: this.state,
      saveState: () => this.saveState(this.state),
      log: this.log,
    };

    try {
      await route.instance.handleMessage(ctx);
    } catch (err) {
      this.log(`Route "${route.id}" error: ${err.message}`);
      await reply(`⚠️ Error di route <b>${escapeHtml(route.id)}</b>: ${escapeHtml(err.message)}`, {
        parseMode: 'HTML',
      });
    }
  }

  async handleCallback(cb) {
    const data = String(cb.data || '');
    if (this.bus) {
      this.bus.publish('callback_query', {
        id: cb.id,
        chatId: cb.message?.chat?.id || null,
        threadId: cb.message?.message_thread_id || null,
        data,
        from: cb.from ? { id: cb.from.id, username: cb.from.username } : null,
      });
    }

    if (data.startsWith('tick:')) return this.handleTick(cb, data);

    for (const route of this.routes) {
      if (typeof route.instance.handleCallback === 'function') {
        const handled = await route.instance.handleCallback({
          route,
          cb,
          data,
          telegram: this.telegram,
          state: this.state,
          saveState: () => this.saveState(this.state),
          log: this.log,
        });
        if (handled) return;
      }
    }
  }

  /**
   * Checkbox button: any tool sends `callback_data: "tick:<key>"` with a label starting with ⬜, and a tap flips it to ✅ and
   * back. The state lives in `ticks` of the state file: `{ "<key>": "<when it was ticked>" }`.
   */
  async handleTick(cb, data) {
    const key = data.slice('tick:'.length);
    const rows = cb.message?.reply_markup?.inline_keyboard || [];
    const button = rows.flat().find((b) => b.callback_data === data);
    if (!key || !button) return this.telegram.answerCallbackQuery(cb.id);
    const done = !button.text.startsWith('✅');
    const inline_keyboard = rows.map((row) =>
      row.map((b) => (b.callback_data === data ? { ...b, text: `${done ? '✅' : '⬜'} ${b.text.replace(/^(✅|⬜)\s*/u, '')}` } : b))
    );
    const res = await this.telegram.editReplyMarkup(cb.message.message_id, { inline_keyboard }, { chatId: cb.message.chat.id });
    if (!res.ok && !/not modified/i.test(res.description || '')) {
      this.log(`Tick "${key}" failed: ${res.description}`);
      return this.telegram.answerCallbackQuery(cb.id, 'Gagal, coba lagi.');
    }
    this.state.ticks = { ...this.state.ticks };
    if (done) this.state.ticks[key] = new Date().toISOString();
    else delete this.state.ticks[key];
    this.saveState(this.state);
    return this.telegram.answerCallbackQuery(cb.id, done ? '✅' : '⬜');
  }
}
