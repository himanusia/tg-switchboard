import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '../config.mjs';
import { escapeHtml } from '../telegram.mjs';

const run = promisify(execFile);
// A full window read takes seconds and holds up everyone else in Orca's queue. While the sidebar is
// unchanged, a chat with a running or blocked task gets one a minute, an idle chat one every 5 minutes.
const FULL_READ_BUSY_MS = 60000;
const FULL_READ_IDLE_MS = 300000;
// Approving may wait for the UI lock, for the user to stop typing, and for Gemini to switch chats twice.
const APPROVE_TIMEOUT_MS = 240000;
const REMIND_EVERY_MS = 3600000;
const RETRY_OPEN_MS = 60000;
const ORCA_REPL_RE =
  /^ORCA_RUNTIME_JSON=("[^"$`\\\n]*"|'[^'\n]*'|[\w./~-]+) +([\w./~-]*\/)?node +([\w./~-]*\/)?orca-rpc\.js +repl( +[\w./~=-]+)*$/;

/**
 * Whether a permission card may be approved without asking. `parts` are its texts from top to bottom, possibly
 * after some text of the chat itself, so a rule has to match the texts right above the buttons, in full.
 */
export function classifyApproval(parts = [], { allowlistFolders = [], allowOrcaRepl = false } = {}) {
  const texts = parts.map((t) => String(t).replace(/[\u2066-\u2069]/g, '').trim());

  if (allowOrcaRepl && /^run command$/i.test(texts.at(-2) || '') && ORCA_REPL_RE.test(texts.at(-1))) {
    return { allowed: true, reason: 'Orca REPL persistent bridge' };
  }

  // The folder question may be followed by the folder's path, but by nothing else.
  const card = [...texts];
  while (card.length > 1 && /^[~/][^\n]*$/.test(card.at(-1))) card.pop();
  const folders = card.at(-1)?.match(/^Allow access to ([^?\n]+)\?$/i)?.[1].split(',').map((f) => f.trim().toLowerCase());
  const listed = new Set(allowlistFolders.map((f) => String(f).toLowerCase()));
  if (folders?.every((f) => listed.has(f))) return { allowed: true, reason: `Folder akses (${folders.join(', ')})` };

  return { allowed: false };
}

const approveArgs = (title, requestId) => ['approve', title, '--yes', '--request', requestId, '--return-to-prev', '--json'];

export function createGeminiAdapter(options = {}) {
  const cliBin = expandHome(options.cliBin || path.join(os.homedir(), '.local', 'bin', 'gemini-desktop-ctl'));
  const defaultChat = options.defaultChat || 'Ringkasan Riwayat Percakapan';
  const watchdogCfg = options.watchdog || {};
  const pendingApprovals = new Map();
  const recentAlerts = new Map();
  const flagged = new Map(); // title of a flagged chat that is not open -> when to look at it again
  let watchdogTimer = null;

  async function runGdc(args, timeoutMs = 60000) {
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:${path.join(os.homedir(), '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    };
    const { stdout } = await run(cliBin, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env });
    return stdout.trim();
  }

  /** Like runGdc, but a command that ran and reported a failure is an answer too. */
  async function runGdcResult(args, timeoutMs) {
    try {
      return JSON.parse(await runGdc(args, timeoutMs));
    } catch (e) {
      try {
        return JSON.parse(e.stdout || e.stderr);
      } catch {
        throw e;
      }
    }
  }

  function getAdapterState(ctx) {
    if (!ctx.state.adapterState) ctx.state.adapterState = {};
    if (!ctx.state.adapterState[ctx.route.id]) {
      ctx.state.adapterState[ctx.route.id] = { targetChat: defaultChat };
    }
    return ctx.state.adapterState[ctx.route.id];
  }

  return {
    startBackground({ route, telegram, log }) {
      if (!watchdogCfg.enabled) return;
      const intervalMs = Number(watchdogCfg.intervalMs || 15000);
      const rules = { allowlistFolders: watchdogCfg.allowlistFolders || [], allowOrcaRepl: Boolean(watchdogCfg.allowOrcaRepl) };
      let lastSidebar = null;
      let lastFullRead = 0;
      let lastError = null;

      const tell = (text, opts = {}) =>
        telegram.sendMessage(text, { threadId: route.threadId, parseMode: 'HTML', ...opts }).catch(() => {});

      /** Approves the card if a rule covers it, else asks on Telegram. Returns whether it was approved. */
      const handleCard = async (title, { id, context, parts }, buttons) => {
        const verdict = classifyApproval(parts, rules);
        if (verdict.allowed) {
          try {
            await runGdc(approveArgs(title, id), APPROVE_TIMEOUT_MS);
            log(`Gemini Auto-ACC "${title}": ${verdict.reason}`);
            await tell(`⚡ <b>Auto-ACC</b> di <b>${escapeHtml(title)}</b>\nAlasan: ${escapeHtml(verdict.reason)}`);
            return true;
          } catch (e) {
            log(`Gemini Auto-ACC failed in "${title}": ${e.message}`);
          }
        }
        const sig = `${title}::${id}`;
        if (Date.now() - (recentAlerts.get(sig) || 0) < REMIND_EVERY_MS) return false;
        recentAlerts.set(sig, Date.now());
        const reqId = crypto.randomBytes(4).toString('hex');
        pendingApprovals.set(reqId, { chatTitle: title, requestId: id, createdAt: Date.now() });
        const labels = buttons.map((b) => b.label).join(', ') || 'Allow';
        await tell(
          `🚩 <b>Butuh ACC</b> di <b>${escapeHtml(title)}</b>\nTombol: [${escapeHtml(labels)}]\nKonteks: ${escapeHtml(context.slice(0, 700))}`,
          {
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: '✅ ACC', callback_data: `gctl:a:${reqId}` },
                  { text: '❌ Tolak', callback_data: `gctl:r:${reqId}` },
                ],
              ],
            },
          }
        );
        return false;
      };

      const checkOpenChat = async (open) => {
        const every = ['in_progress', 'needs_attention'].includes(open?.state) ? FULL_READ_BUSY_MS : FULL_READ_IDLE_MS;
        const sidebar = JSON.stringify([open?.title, open?.state]);
        if (sidebar === lastSidebar && Date.now() - lastFullRead < every) return;
        const status = JSON.parse(await runGdc(['status', '--json'], 60000));
        lastSidebar = sidebar;
        lastFullRead = Date.now();
        if (!status.approvalPending) return;
        const title = (status.activeChat?.title || status.window?.title || 'Gemini').replace(/^Gemini\s+[—-]\s+/i, '').trim();
        // The next card of the same task may come right after an approval.
        if (await handleCard(title, status.approvalRequest, status.approvalButtons || [])) lastSidebar = null;
      };

      /** Reading a card in another chat means opening that chat for a moment, so do it once per flag, not every round. */
      const checkFlaggedChat = async (title, twins) => {
        const known = flagged.get(title);
        if (known && Date.now() < known.nextLook) return;
        const problem = async (why, retryMs) => {
          flagged.set(title, { nextLook: Date.now() + retryMs, told: true });
          if (!known?.told) await tell(`🚩 <b>Butuh perhatian</b> di <b>${escapeHtml(title)}</b>\n${escapeHtml(why)}`);
        };
        if (twins > 1) return problem('Ada beberapa chat dengan judul ini, jadi harus dibuka manual.', REMIND_EVERY_MS);

        const seen = await runGdcResult(['approve', title, '--return-to-prev', '--json'], APPROVE_TIMEOUT_MS);
        if (seen.warning) log(`Gemini watchdog: ${seen.warning}`);
        if (seen.status === 'awaiting_confirmation') {
          flagged.set(title, { nextLook: Date.now() + REMIND_EVERY_MS, told: true });
          const card = { id: seen.request, context: seen.context, parts: seen.parts };
          if (await handleCard(title, card, seen.buttons)) flagged.delete(title);
        } else if (seen.status === 'no_approval_pending') {
          await problem('Bukan kartu izin, kemungkinan pertanyaan. Jawab langsung di Gemini.', REMIND_EVERY_MS);
        } else {
          await problem(`Belum bisa dibuka otomatis: ${seen.error || seen.status}`, RETRY_OPEN_MS);
        }
      };

      const check = async () => {
        try {
          const { chats } = JSON.parse(await runGdc(['list-chats', '--json'], 60000));
          await checkOpenChat(chats.find((c) => c.selected));
          const waiting = chats.filter((c) => c.state === 'needs_attention' && !c.selected).map((c) => c.title);
          for (const title of flagged.keys()) if (!waiting.includes(title)) flagged.delete(title);
          for (const title of new Set(waiting)) await checkFlaggedChat(title, chats.filter((c) => c.title === title).length);
          lastError = null;
        } catch (e) {
          if (e.message !== lastError) log(`Gemini watchdog: ${e.message}`);
          lastError = e.message;
        } finally {
          if (watchdogTimer) watchdogTimer = setTimeout(check, intervalMs);
        }
      };
      watchdogTimer = setTimeout(check, intervalMs);
    },

    stopBackground() {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    },

    async handleMessage(ctx) {
      const text = ctx.text.trim();
      const st = getAdapterState(ctx);

      if (!text || text === '/help' || text === 'help') {
        await ctx.reply(
          [
            '✨ <b>Gemini Desktop Adapter</b>',
            '• Chat biasa → kirim ke tab target & ambil balasannya',
            '• <code>/chats</code> → daftar sesi di Gemini Desktop',
            '• <code>/status</code> → status tab aktif saat ini',
            '• <code>/target &lt;nama tab&gt;</code> → ganti tab default chat biasa',
            '• <code>/spawn &lt;prompt&gt;</code> → buat sesi Task baru',
            '• <code>/send &lt;nama tab&gt; | &lt;pesan&gt;</code> → kirim pesan ke tab tertentu',
            '• <code>/approve &lt;nama tab&gt;</code> → klik Allow/Izinkan di tab tertentu',
          ].join('\n'),
          { parseMode: 'HTML' }
        );
        return;
      }

      if (text === '/chats' || text === 'chats') {
        const raw = await runGdc(['list-chats']);
        const top = raw.split('\n').slice(0, 18).join('\n');
        await ctx.reply(`<pre>${escapeHtml(top)}</pre>`, { parseMode: 'HTML' });
        return;
      }

      if (text === '/status' || text === 'status') {
        const data = JSON.parse(await runGdc(['status', '--json']));
        await ctx.reply(
          `Tab aktif: <b>${escapeHtml(data.activeChat?.title || data.window?.title)}</b>\nModel: ${escapeHtml(data.currentModel || '-')}\nGenerating: ${data.generating ? 'Ya' : 'Tidak'}\nApproval pending: ${data.approvalPending ? '🚩 Ya' : 'Tidak'}\nTarget default: <code>${escapeHtml(st.targetChat)}</code>`,
          { parseMode: 'HTML' }
        );
        return;
      }

      if (text.startsWith('/target ')) {
        const nextTarget = text.slice('/target '.length).trim();
        st.targetChat = nextTarget || st.targetChat;
        ctx.saveState();
        await ctx.reply(`Target chat default diubah ke: <b>${escapeHtml(st.targetChat)}</b>`, {
          parseMode: 'HTML',
        });
        return;
      }

      if (text.startsWith('/spawn ')) {
        const prompt = text.slice('/spawn '.length).trim();
        await ctx.reply('⏳ Membuat sesi Task baru di Gemini Desktop...');
        const res = JSON.parse(await runGdc(['spawn', '--return-to-prev', '--json', prompt], 90000));
        await ctx.reply(
          `✅ Sesi Task baru dibuat: <b>${escapeHtml(res.agent?.chatTitle || 'baru')}</b> (status: ${escapeHtml(res.agent?.status || 'ok')})`,
          { parseMode: 'HTML' }
        );
        return;
      }

      if (text.startsWith('/approve')) {
        const tab = text.slice('/approve'.length).trim();
        const args = ['approve'];
        if (tab) args.push(tab);
        args.push('--yes', '--return-to', st.targetChat, '--json');
        const res = JSON.parse(await runGdc(args, 45000));
        await ctx.reply(
          `✅ ACC berhasil di <b>${escapeHtml(res.windowTitle)}</b> (tombol: ${escapeHtml(res.clicked?.label || 'Allow')})`,
          { parseMode: 'HTML' }
        );
        return;
      }

      if (text.startsWith('/send ')) {
        const rest = text.slice('/send '.length);
        const sep = rest.indexOf('|');
        if (sep === -1) {
          await ctx.reply('Format: /send <nama tab> | <pesan>');
          return;
        }
        const tab = rest.slice(0, sep).trim();
        const body = rest.slice(sep + 1).trim();
        await ctx.reply(`⏳ Mengirim ke "${escapeHtml(tab)}"...`, { parseMode: 'HTML' });
        await runGdc(['send', '--to', tab, '--json', '--', body], 90000);
        await runGdc(['switch-chat', st.targetChat, '--json'], 30000);
        await ctx.reply(`✅ Terkirim ke <b>${escapeHtml(tab)}</b>.`, { parseMode: 'HTML' });
        return;
      }

      await ctx.reply(`⏳ Meneruskan ke <b>${escapeHtml(st.targetChat)}</b>...`, { parseMode: 'HTML' });
      const res = JSON.parse(await runGdc(['send', '--to', st.targetChat, '--wait', '--timeout', '180000', '--json', '--', text], 270000));
      if (res.reply) {
        await ctx.reply(res.reply);
      } else {
        await ctx.reply(`Selesai (status: ${res.status || 'ok'}), cek tab "${st.targetChat}" di Gemini Desktop.`);
      }
    },

    async handleCallback(ctx) {
      if (!ctx.data.startsWith('gctl:')) return false;
      const [, action, reqId] = ctx.data.split(':');
      const item = pendingApprovals.get(reqId);
      if (!item) {
        await ctx.telegram.answerCallbackQuery(ctx.cb.id, 'Permintaan ini sudah diproses atau kedaluwarsa.').catch(() => {});
        return true;
      }
      pendingApprovals.delete(reqId);
      if (action !== 'r') flagged.delete(item.chatTitle); // its next card is a new one

      const chatId = ctx.cb.message?.chat?.id;
      const threadId = ctx.cb.message?.message_thread_id || null;
      if (action === 'r') {
        await ctx.telegram.answerCallbackQuery(ctx.cb.id, 'Ditolak.').catch(() => {});
        await ctx.telegram
          .sendMessage(`❌ Ditolak untuk <b>${escapeHtml(item.chatTitle)}</b>.`, { chatId, threadId, parseMode: 'HTML' })
          .catch(() => {});
        return true;
      }

      await ctx.telegram.answerCallbackQuery(ctx.cb.id, `Menyetujui di ${item.chatTitle}...`).catch(() => {});
      try {
        const res = JSON.parse(await runGdc(approveArgs(item.chatTitle, item.requestId), APPROVE_TIMEOUT_MS));
        await ctx.telegram
          .sendMessage(
            `✅ <b>ACC berhasil</b> di <b>${escapeHtml(res.windowTitle)}</b> (klik: ${escapeHtml(res.clicked?.label || 'Allow')})`,
            { chatId, threadId, parseMode: 'HTML' }
          )
          .catch(() => {});
      } catch (e) {
        await ctx.telegram
          .sendMessage(`⚠️ Gagal klik ACC di <b>${escapeHtml(item.chatTitle)}</b>: ${escapeHtml(e.message)}`, {
            chatId,
            threadId,
            parseMode: 'HTML',
          })
          .catch(() => {});
      }
      return true;
    },
  };
}
