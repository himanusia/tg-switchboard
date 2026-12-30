import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

const COMMAND_HEAD_RE = /^(run command|perintah)$/i;
const REVIEW_NOTE_RE = /^Tinjau tindakan dan info yang mungkin Anda anggap sensitif\.( Tinjau risiko)?$/;
const REMOTE_RE = /^Let Gemini run this task on a remote computer with network access\?$/i;
const REMOTE_NOTE_RE = /^This chat includes information from your Mac\. Because your remote computer has network access/i;
const PLAIN_SCRIPT_RE = /^python3 - ?<< ?'?(EOF|PY)'?\s[\s\S]*\s\1$/;
const RISKY_SCRIPT_RE =
  /https?:|ftp|\.env|\.ssh|\b(requests|urllib|httpx?|aiohttp|socket|smtplib|paramiko|boto3?|subprocess|system|popen|exec|eval|compile|__import__|importlib|ctypes|pickle|environ|getenv|curl|wget|ssh|scp|rsync|git|pip|unlink|remove|rmdir|rmtree|rename|token|secret|password|passwd|api_?key|credential|cookie|keychain)\b/i;

// Internet is allowed by default. What still asks: secrets, the owner's own data, sending something out, deleting,
// logging in to another machine, and code that hides what it runs. Only the visible text can be checked.
const SECRET_RE =
  /\.env\b|\.ssh\b|\.npmrc|\.netrc|\.aws\b|id_rsa|\/Users\/|\b(environ|getenv|printenv|\w*token|\w*secret|password|passwd|\w*api_?key|credentials?|cookies?|keychain|authorization|bearer|himhim\w*|himanusia)\b/i;
const DELETE_RE = /\b(rm|unlink|rmdir|rmtree|shred|mkfs|removedirs|delete)\b|\bos\.remove\b|\bpurge\b/i;
const SEND_RE =
  /\b(POST|PUT|PATCH)\b|\.(post|put|patch|sendall|sendto)\(|\b(files|data|json|body)\s*=\s*[^=\n]*\b(open|read|requests?|urlencode)\b|\b(urlopen|Request)\([^)\n]*\bdata\s*=|\bcurl\b[^\n|;&]*\s(-[a-zA-Z]*[dFTu]\b|-d\S|--(data|form|upload|json|user)\S*)|--post-(data|file)|\b(smtplib|ftplib|paramiko|socket|ssh|scp|sftp|rsync|nc|ncat|telnet|sendmail|webhook)\b|\bgit\s+push\b/;
const HIDDEN_RE = /\b(eval|exec|__import__|importlib|ctypes|pickle|marshal|base64|b64decode|fromhex|xxd)\b|\|\s*(sudo\s+)?(ba|z|da)?sh\b|\|\s*python3?\s*(-\s*)?($|[\n;&|])|<\(/i;
const harmless = (cmd) => ![SECRET_RE, DELETE_RE, SEND_RE, HIDDEN_RE].some((re) => re.test(cmd));

// One Orca command, with nothing chained to it, substituted in it or written to a file.
const ORCA_COMMAND_RE =
  /^(ORCA_RUNTIME_JSON=("[^"$`\\\n]*"|'[^'\n]*'|[\w./~-]+) +)?([\w./~-]*\/)?(orca|node +([\w./~-]*\/)?orca-rpc\.js)( +("[^"$`\\]*"|'[^']*'|[\w./~=:,@%+-]+))+$/;
const ORCA_REMOVE_RE = /\b(remove|kill|reset|destroy|close|stop)\b/i;

/**
 * Whether a permission card may be approved without asking. `parts` are its texts from top to bottom, possibly
 * after some text of the chat itself, so a rule has to match the texts right above the buttons, in full.
 */
export function classifyApproval(parts = [], { allowlistFolders = [], allowOrcaRepl = false, allowOrcaCommands = false, allowPlainScripts = false, allowInternet = false } = {}) {
  const texts = parts.map((t) => String(t).replace(/[\u2066-\u2069]/g, '').trim());
  // Gemini's own line under a command; it says nothing about the command.
  if (REVIEW_NOTE_RE.test(texts.at(-1))) texts.pop();

  if (allowOrcaRepl && COMMAND_HEAD_RE.test(texts.at(-2) || '') && ORCA_REPL_RE.test(texts.at(-1))) {
    return { allowed: true, reason: 'Orca REPL persistent bridge' };
  }

  if (allowOrcaCommands && COMMAND_HEAD_RE.test(texts.at(-2) || '') && ORCA_COMMAND_RE.test(texts.at(-1))) {
    const cmd = texts.at(-1).replace(/^ORCA_RUNTIME_JSON=("[^"]*"|'[^']*'|\S+) +/, '');
    if (harmless(cmd) && !ORCA_REMOVE_RE.test(cmd)) return { allowed: true, reason: 'Perintah Orca' };
  }

  // A script on Gemini's own remote computer that only works on its files: no network, no deleting, no secrets, no
  // other program. Anything the pattern does not know is asked, so a false alarm costs one question.
  const ask = texts.findIndex((t) => REMOTE_RE.test(t));
  if ((allowPlainScripts || allowInternet) && ask !== -1) {
    const [script, ...rest] = texts.slice(ask + 1);
    if (allowInternet && script && !REMOTE_NOTE_RE.test(script) && rest.every((t) => REMOTE_NOTE_RE.test(t)) && harmless(script)) {
      return { allowed: true, reason: 'Internet di komputer Gemini' };
    }
    const wellFormed = PLAIN_SCRIPT_RE.test(script || '') && rest.every((t) => REMOTE_NOTE_RE.test(t));
    return allowPlainScripts && wellFormed && !RISKY_SCRIPT_RE.test(script) ? { allowed: true, reason: 'Skrip biasa di komputer Gemini' } : { allowed: false };
  }

  // The folder question may be followed by Gemini's line that repeats the same folders, or by the folder's path, but
  // by nothing else.
  const names = (t, re) => t?.match(re)?.[1].split(',').map((f) => f.trim().toLowerCase());
  const card = [...texts];
  const repeated = names(card.at(-1), /^Allow Gemini to see and control ([^?\n]+) to complete your task\?( Learn more)?$/i);
  if (repeated) card.pop();
  while (card.length > 1 && /^[~/][^\n]*$/.test(card.at(-1))) card.pop();
  const folders = names(card.at(-1), /^Allow access to ([^?\n]+)\?$/i);
  if (repeated && String(repeated) !== String(folders)) return { allowed: false };
  const listed = new Set(allowlistFolders.map((f) => String(f).toLowerCase()));
  if (folders?.every((f) => listed.has(f))) return { allowed: true, reason: `Folder akses (${folders.join(', ')})` };

  return { allowed: false };
}

/** Chats with the same title get gemini-desktop-ctl's own names for them: "Title#1" is the top one. */
export function nameTwins(chats) {
  const total = Map.groupBy(chats, (c) => c.title);
  return chats.map((c) => {
    const twins = total.get(c.title);
    return twins.length > 1 ? { ...c, title: `${c.title}#${twins.indexOf(c) + 1}` } : c;
  });
}

const approveArgs = (title, requestId) => ['approve', title, '--yes', '--request', requestId, '--return-to-prev', '--json'];

export function createGeminiAdapter(options = {}) {
  const cliBin = expandHome(options.cliBin || path.join(os.homedir(), '.local', 'bin', 'gemini-desktop-ctl'));
  const defaultChat = options.defaultChat || 'Ringkasan Riwayat Percakapan';
  const watchdogCfg = options.watchdog || {};
  // One Telegram message per thing that waits, gone as soon as it is settled, by whomever. Kept in the state file, so
  // buttons and cleanup outlive a restart. { reqId, chatTitle, requestId (null: a question), messageId, at, rejected }
  let cards = [];
  let persist = () => {};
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

  async function drop(telegram, card) {
    cards.splice(cards.indexOf(card), 1);
    persist();
    if (card.messageId) await telegram.removeMessage(card.messageId).catch(() => {});
  }

  /** What waited in this chat is settled, except the request that is still on screen. */
  async function settle(telegram, title, keepRequest = undefined) {
    for (const card of cards.filter((c) => c.chatTitle === title && c.requestId !== keepRequest && !c.busy)) await drop(telegram, card);
  }

  return {
    startBackground({ route, telegram, state = {}, saveState = () => {}, log }) {
      state.adapterState ||= {};
      const saved = (state.adapterState[route.id] ||= { targetChat: defaultChat });
      cards = saved.cards ||= [];
      for (const card of cards) delete card.busy;
      persist = saveState;
      if (!watchdogCfg.enabled) return;
      const intervalMs = Number(watchdogCfg.intervalMs || 15000);
      // Every folder inside a `workFolders` directory is a work folder, also one made after the daemon started.
      const workFolders = () =>
        (watchdogCfg.workFolders || []).flatMap((dir) => {
          try {
            return fs.readdirSync(expandHome(dir), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
          } catch {
            return [];
          }
        });
      const rules = () => ({
        allowlistFolders: [...(watchdogCfg.allowlistFolders || []), ...workFolders()],
        allowOrcaRepl: Boolean(watchdogCfg.allowOrcaRepl),
        allowOrcaCommands: Boolean(watchdogCfg.allowOrcaCommands),
        allowPlainScripts: Boolean(watchdogCfg.allowPlainScripts),
        allowInternet: Boolean(watchdogCfg.allowInternet),
      });
      // Chats of an unattended job: its own manager gives up on a card nobody may approve, so the owner is not asked.
      const unattended = (title) =>
        (watchdogCfg.unattendedFiles || []).some((file) => {
          try {
            return JSON.parse(fs.readFileSync(expandHome(file), 'utf8')).includes(title.replace(/#\d+$/, ''));
          } catch {
            return false;
          }
        });
      let lastSidebar = null;
      let lastFullRead = 0;
      let lastError = null;

      const tell = (text, opts = {}) =>
        telegram.sendMessage(text, { threadId: route.threadId, parseMode: 'HTML', ...opts }).catch(() => {});

      /** Approves the card if a rule covers it, else asks on Telegram. Returns whether it was approved. */
      const handleCard = async (title, { id, context, parts }, buttons) => {
        const verdict = classifyApproval(parts, rules());
        if (verdict.allowed) {
          try {
            await runGdc(approveArgs(title, id), APPROVE_TIMEOUT_MS);
            log(`Gemini Auto-ACC "${title}": ${verdict.reason}`);
            await settle(telegram, title);
            return true;
          } catch (e) {
            log(`Gemini Auto-ACC failed in "${title}": ${e.message}`);
          }
        }
        if (unattended(title)) {
          log(`Gemini left "${title}" to its manager: ${context.slice(0, 200)}`);
          await settle(telegram, title);
          return false;
        }
        await settle(telegram, title, id);
        const known = cards.find((c) => c.chatTitle === title && c.requestId === id);
        if (known && (known.rejected || known.busy || Date.now() - known.at < REMIND_EVERY_MS)) return false;
        if (known) await drop(telegram, known); // the reminder replaces it
        const reqId = crypto.randomBytes(4).toString('hex');
        const labels = buttons.map((b) => b.label).join(', ') || 'Allow';
        const sent = await tell(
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
        cards.push({ reqId, chatTitle: title, requestId: id, context: context.slice(0, 700), messageId: sent?.result?.message_id ?? null, at: Date.now() });
        persist();
        return false;
      };

      const checkOpenChat = async (open) => {
        const every = ['in_progress', 'needs_attention'].includes(open?.state) ? FULL_READ_BUSY_MS : FULL_READ_IDLE_MS;
        const sidebar = JSON.stringify([open?.title, open?.state]);
        if (sidebar === lastSidebar && Date.now() - lastFullRead < every) return;
        const status = JSON.parse(await runGdc(['status', '--json'], 60000));
        lastSidebar = sidebar;
        lastFullRead = Date.now();
        const shown = (status.activeChat?.title || status.window?.title || 'Gemini').replace(/^Gemini\s+[—-]\s+/i, '').trim();
        const title = open?.title.replace(/#\d+$/, '') === shown ? open.title : shown;
        if (!status.approvalPending) return settle(telegram, title);
        // The next card of the same task may come right after an approval.
        if (await handleCard(title, status.approvalRequest, status.approvalButtons || [])) lastSidebar = null;
      };

      /** Reading a card in another chat means opening that chat for a moment, so do it once per flag, not every round. */
      const checkFlaggedChat = async (title) => {
        const known = flagged.get(title);
        if (known && Date.now() < known.nextLook) return;
        const problem = async (why, retryMs) => {
          flagged.set(title, { nextLook: Date.now() + retryMs });
          if (cards.some((c) => c.chatTitle === title && c.requestId === null)) return;
          await settle(telegram, title);
          if (unattended(title)) return log(`Gemini left "${title}" to its manager: ${why}`);
          const sent = await tell(`🚩 <b>Butuh perhatian</b> di <b>${escapeHtml(title)}</b>\n${escapeHtml(why)}`);
          cards.push({ reqId: null, chatTitle: title, requestId: null, context: why, messageId: sent?.result?.message_id ?? null, at: Date.now() });
          persist();
        };
        const seen = await runGdcResult(['approve', title, '--return-to-prev', '--json'], APPROVE_TIMEOUT_MS);
        if (seen.warning) log(`Gemini watchdog: ${seen.warning}`);
        if (seen.status === 'awaiting_confirmation') {
          flagged.set(title, { nextLook: Date.now() + REMIND_EVERY_MS });
          const card = { id: seen.request, context: seen.context, parts: seen.parts };
          if (await handleCard(title, card, seen.buttons)) flagged.delete(title);
        } else if (seen.status === 'session_error') {
          await problem(`Sesinya error: ${seen.error}. Kerjaannya berhenti, lanjutin di chat baru.`, REMIND_EVERY_MS);
        } else if (seen.status === 'no_approval_pending') {
          await problem('Bukan kartu izin, kemungkinan pertanyaan. Jawab langsung di Gemini.', REMIND_EVERY_MS);
        } else {
          await problem(`Belum bisa dibuka otomatis: ${seen.error || seen.status}`, RETRY_OPEN_MS);
        }
      };

      const check = async () => {
        try {
          const chats = nameTwins(JSON.parse(await runGdc(['list-chats', '--json'], 60000)).chats);
          const open = chats.find((c) => c.selected);
          await checkOpenChat(open);
          // a chat that no longer waits was answered in Gemini or by an agent
          for (const title of new Set(cards.map((c) => c.chatTitle))) {
            if (title !== open?.title && !chats.some((c) => c.title === title && c.state === 'needs_attention')) await settle(telegram, title);
          }
          const waiting = chats.filter((c) => c.state === 'needs_attention' && !c.selected).map((c) => c.title);
          for (const title of flagged.keys()) if (!waiting.includes(title)) flagged.delete(title);
          for (const title of new Set(waiting)) await checkFlaggedChat(title);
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
      const card = cards.find((c) => c.reqId === reqId);
      const messageId = ctx.cb.message?.message_id;
      if (!card) {
        await ctx.telegram.answerCallbackQuery(ctx.cb.id, 'Udah diproses.').catch(() => {});
        if (messageId) await ctx.telegram.removeMessage(messageId).catch(() => {});
        return true;
      }
      if (card.busy) {
        await ctx.telegram.answerCallbackQuery(ctx.cb.id, 'Lagi diproses.').catch(() => {});
        return true;
      }
      if (action === 'r') {
        // remembered, so it is not asked again while the card is still there in Gemini
        card.rejected = true;
        card.messageId = null;
        persist();
        await ctx.telegram.answerCallbackQuery(ctx.cb.id, 'Ditolak.').catch(() => {});
        if (messageId) await ctx.telegram.removeMessage(messageId, { fallback: '❌ Ditolak' }).catch(() => {});
        return true;
      }

      card.busy = true;
      await ctx.telegram.answerCallbackQuery(ctx.cb.id, `Menyetujui di ${card.chatTitle}...`).catch(() => {});
      try {
        await runGdc(approveArgs(card.chatTitle, card.requestId), APPROVE_TIMEOUT_MS);
        flagged.delete(card.chatTitle); // its next card is a new one
        await drop(ctx.telegram, card);
      } catch (e) {
        delete card.busy;
        if (messageId) {
          await ctx.telegram
            .editMessageText(messageId, `⚠️ Gagal klik ACC di <b>${escapeHtml(card.chatTitle)}</b>: ${escapeHtml(e.message.slice(0, 300))}`, {
              parseMode: 'HTML',
              replyMarkup: ctx.cb.message.reply_markup,
            })
            .catch(() => {});
        }
      }
      return true;
    },
  };
}
