import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config.mjs';
import { escapeHtml } from '../telegram.mjs';

const DANGEROUS_RE = /\b(rm\s+-rf|git\s+push|force|sudo|mkfs|dd\s+if=|shutdown|reboot|drop\s+table)\b/i;

export function classifyApprovalContext(contextText, { allowlistFolders = [], allowOrcaRepl = false } = {}) {
  const ctx = String(contextText || '');
  if (!ctx || DANGEROUS_RE.test(ctx)) {
    return { allowed: false, reason: 'unsafe_or_empty' };
  }

  if (allowOrcaRepl && /orca-rpc\.js\s+repl/i.test(ctx) && /ORCA_RUNTIME_JSON/i.test(ctx)) {
    return { allowed: true, reason: 'Orca REPL persistent bridge' };
  }

  const normalizedAllowed = allowlistFolders.map((f) => String(f).toLowerCase());
  const folderMatch = ctx.match(/Allow access to\s+([^?]+)\?/i);
  if (folderMatch && normalizedAllowed.length > 0) {
    const requested = folderMatch[1]
      .split(',')
      .map((s) => s.replace(/[\u2068\u2069]/g, '').trim().toLowerCase())
      .filter(Boolean);
    if (requested.length > 0 && requested.every((f) => normalizedAllowed.includes(f))) {
      return { allowed: true, reason: `Folder akses (${requested.join(', ')})` };
    }
  }

  return { allowed: false, reason: 'requires_manual_confirm' };
}

export function createGeminiAdapter(options = {}) {
  const cliBin = expandHome(options.cliBin || path.join(os.homedir(), '.local', 'bin', 'gemini-desktop-ctl'));
  const defaultChat = options.defaultChat || 'Ringkasan Riwayat Percakapan';
  const watchdogCfg = options.watchdog || {};
  const pendingApprovals = new Map();
  const recentAlerts = new Map();
  let watchdogTimer = null;

  function runGdc(args, timeoutMs = 60000) {
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:${path.join(os.homedir(), '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    };
    return execFileSync(cliBin, args, { encoding: 'utf8', timeout: timeoutMs, env }).trim();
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
      let busy = false;

      watchdogTimer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const status = JSON.parse(runGdc(['status', '--json'], 20000));
          if (!status.approvalPending) return;

          const winTitle = (status.activeChat?.title || status.window?.title || 'Gemini')
            .replace(/^Gemini\s+[—-]\s+/i, '')
            .trim();
          const buttons = status.approvalButtons || [];
          const contextText = buttons.map((b) => b.label).join(' | ');
          const request = status.approvalRequest;
          const sig = `${winTitle}::${buttons[0]?.label || ''}::${contextText.slice(0, 120)}`;
          const lastAt = recentAlerts.get(sig) || 0;
          if (Date.now() - lastAt < 30000) return;

          const check = classifyApprovalContext(contextText, {
            allowlistFolders: watchdogCfg.allowlistFolders || [],
            allowOrcaRepl: Boolean(watchdogCfg.allowOrcaRepl),
          });

          if (check.allowed) {
            runGdc(['approve', winTitle, '--yes', '--request', request.id, '--json'], 60000);
            recentAlerts.set(sig, Date.now());
            log(`Gemini Auto-ACC "${winTitle}": ${check.reason}`);
            await telegram
              .sendMessage(`⚡ <b>Auto-ACC</b> di <b>${escapeHtml(winTitle)}</b>\nAlasan: ${escapeHtml(check.reason)}`, {
                threadId: route.threadId,
                parseMode: 'HTML',
              })
              .catch(() => {});
            return;
          }

          recentAlerts.set(sig, Date.now());
          const reqId = crypto.randomBytes(4).toString('hex');
          pendingApprovals.set(reqId, { chatTitle: winTitle, requestId: request.id, createdAt: Date.now() });
          const labels = buttons.map((b) => b.label).join(', ') || 'Allow';
          await telegram
            .sendMessage(
              `🚩 <b>Butuh ACC</b> di <b>${escapeHtml(winTitle)}</b>\nTombol: [${escapeHtml(labels)}]\nKonteks: ${escapeHtml(request.context.slice(0, 700))}`,
              {
                threadId: route.threadId,
                parseMode: 'HTML',
                replyMarkup: {
                  inline_keyboard: [
                    [
                      { text: '✅ ACC', callback_data: `gctl:a:${reqId}` },
                      { text: '❌ Tolak', callback_data: `gctl:r:${reqId}` },
                    ],
                  ],
                },
              }
            )
            .catch(() => {});
        } catch {
        } finally {
          busy = false;
        }
      }, intervalMs);
    },

    stopBackground() {
      if (watchdogTimer) clearInterval(watchdogTimer);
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
        const raw = runGdc(['list-chats']);
        const top = raw.split('\n').slice(0, 18).join('\n');
        await ctx.reply(`<pre>${escapeHtml(top)}</pre>`, { parseMode: 'HTML' });
        return;
      }

      if (text === '/status' || text === 'status') {
        const data = JSON.parse(runGdc(['status', '--json']));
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
        const res = JSON.parse(runGdc(['spawn', '--return-to-prev', '--json', prompt], 90000));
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
        const res = JSON.parse(runGdc(args, 45000));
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
        runGdc(['send', '--to', tab, '--json', '--', body], 90000);
        runGdc(['switch-chat', st.targetChat, '--json'], 30000);
        await ctx.reply(`✅ Terkirim ke <b>${escapeHtml(tab)}</b>.`, { parseMode: 'HTML' });
        return;
      }

      await ctx.reply(`⏳ Meneruskan ke <b>${escapeHtml(st.targetChat)}</b>...`, { parseMode: 'HTML' });
      const res = JSON.parse(runGdc(['send', '--to', st.targetChat, '--wait', '--timeout', '180000', '--json', '--', text], 270000));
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
        const res = JSON.parse(runGdc(['approve', item.chatTitle, '--yes', '--request', item.requestId, '--json'], 60000));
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
