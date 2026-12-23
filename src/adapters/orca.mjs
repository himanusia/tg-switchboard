import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config.mjs';
import { escapeHtml } from '../telegram.mjs';

const DEFAULT_RUNTIME_JSON = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'orca',
  'orca-runtime.json'
);

export function readOrcaRuntime(runtimeJsonPath = DEFAULT_RUNTIME_JSON) {
  const resolved = expandHome(runtimeJsonPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Orca runtime file not found: ${resolved}`);
  }
  const data = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  const unixTransport = Array.isArray(data.transports) ? data.transports.find((t) => t && t.kind === 'unix') : null;
  const sock = unixTransport?.endpoint || data.socketPath || data.rpcSocketPath;
  const token = data.authToken || data.token;
  if (!sock || !token) {
    throw new Error('Invalid orca-runtime.json (missing socketPath or authToken)');
  }
  return { socketPath: sock, authToken: token };
}

export function orcaRpcCall(method, params = {}, { runtimeJsonPath = DEFAULT_RUNTIME_JSON, timeoutMs = 15000 } = {}) {
  const { socketPath, authToken } = readOrcaRuntime(runtimeJsonPath);
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const sock = net.createConnection(socketPath);
    let buf = '';
    let done = false;

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        sock.destroy();
        reject(new Error(`Orca RPC timeout (${method})`));
      }
    }, timeoutMs);

    sock.on('connect', () => {
      const req = JSON.stringify({ id, authToken, method, params }) + '\n';
      sock.write(req);
    });

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === id) {
            done = true;
            clearTimeout(timer);
            sock.end();
            if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else resolve(msg.result);
            return;
          }
        } catch {}
      }
    });

    sock.on('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

export function createOrcaAdapter(options = {}) {
  const runtimeJsonPath = options.runtimeJson || DEFAULT_RUNTIME_JSON;
  const rpc = (method, params = {}, timeoutMs = 15000) =>
    orcaRpcCall(method, params, { runtimeJsonPath, timeoutMs });

  function getAdapterState(ctx) {
    if (!ctx.state.adapterState) ctx.state.adapterState = {};
    if (!ctx.state.adapterState[ctx.route.id]) {
      ctx.state.adapterState[ctx.route.id] = {
        targetTerminal: options.defaultTerminal || '',
        targetWorktree: options.defaultWorktree || '',
      };
    }
    return ctx.state.adapterState[ctx.route.id];
  }

  return {
    async handleMessage(ctx) {
      const text = ctx.text.trim();
      const st = getAdapterState(ctx);

      if (!text || text === '/help' || text === 'help') {
        await ctx.reply(
          [
            '🐋 <b>Orca Adapter</b>',
            '• <code>status</code> → status runtime Orca',
            '• <code>worktrees</code> → daftar project & worktree aktif',
            '• <code>terminals</code> → daftar terminal/tab yang terbuka',
            '• <code>read &lt;handle&gt;</code> → baca output terakhir terminal',
            '• <code>use &lt;terminal_handle&gt;</code> → set terminal default untuk chat biasa',
            '• <code>send &lt;handle&gt; | &lt;teks&gt;</code> → kirim input + Enter ke terminal tertentu',
            '• <code>exec &lt;command&gt;</code> → jalankan command di Orca (worktree default)',
            '• Chat biasa → langsung kirim ke terminal target (jika sudah di-<code>use</code>)',
          ].join('\n'),
          { parseMode: 'HTML' }
        );
        return;
      }

      const norm = text.startsWith('/') ? text.slice(1) : text;

      if (norm === 'status') {
        const s = await rpc('status.get', {});
        await ctx.reply(
          `🐋 <b>Orca Status</b>\n• Version: <code>${escapeHtml(s.appVersion || '-')}</code>\n• Platform: ${escapeHtml(s.hostPlatform || '-')}\n• Target terminal: <code>${escapeHtml(st.targetTerminal || '(belum diset)')}</code>\n• Target worktree: <code>${escapeHtml(st.targetWorktree || '(default)')}</code>`,
          { parseMode: 'HTML' }
        );
        return;
      }

      if (norm === 'worktrees' || norm === 'projects') {
        const [projRes, wtRes] = await Promise.all([rpc('project.list', {}), rpc('worktree.list', {})]);
        const projects = new Map((projRes.projects || projRes || []).map((p) => [p.id, p.displayName || p.name || p.id]));
        const list = (wtRes.worktrees || wtRes || []).filter((w) => !w.isArchived).slice(0, 20);
        const lines = list.map((w) => {
          const pName = projects.get(w.projectId) || w.projectId || '-';
          return `${pName} / ${w.displayName || w.name} [${w.id}]`;
        });
        await ctx.reply(`<pre>${escapeHtml(lines.join('\n') || '(tidak ada worktree aktif)')}</pre>`, {
          parseMode: 'HTML',
        });
        return;
      }

      if (norm === 'terminals' || norm === 'terms') {
        const res = await rpc('terminal.list', { includeVisualLayouts: false, limit: 25 });
        const terms = res.terminals || res || [];
        const lines = terms.map(
          (t) => `${t.handle || t.id} | ${t.title || '(untitled)'} ${t.cwd ? `(${path.basename(t.cwd)})` : ''}`
        );
        await ctx.reply(`<pre>${escapeHtml(lines.join('\n') || '(tidak ada terminal terbuka)')}</pre>`, {
          parseMode: 'HTML',
        });
        return;
      }

      if (norm.startsWith('use ')) {
        const handle = norm.slice(4).trim();
        st.targetTerminal = handle;
        ctx.saveState();
        await ctx.reply(`Target terminal Orca diubah ke: <code>${escapeHtml(handle)}</code>`, {
          parseMode: 'HTML',
        });
        return;
      }

      if (norm.startsWith('read ')) {
        const handle = norm.slice(5).trim() || st.targetTerminal;
        const res = await rpc('terminal.read', { terminal: handle, limit: 80, screen: true });
        const out = (res.output || res.text || res.screen || JSON.stringify(res)).slice(-3200);
        await ctx.reply(`<pre>${escapeHtml(out || '(kosong)')}</pre>`, { parseMode: 'HTML' });
        return;
      }

      if (norm.startsWith('send ')) {
        const rest = norm.slice(5);
        const sep = rest.indexOf('|');
        if (sep === -1) {
          await ctx.reply('Format: send <terminal_handle> | <teks>');
          return;
        }
        const handle = rest.slice(0, sep).trim();
        const body = rest.slice(sep + 1).trim();
        await rpc('terminal.send', {
          terminal: handle,
          text: body,
          enter: true,
          client: { id: 'tg-switchboard', type: 'desktop' },
        });
        await ctx.reply(`✅ Terkirim ke terminal <code>${escapeHtml(handle)}</code>.`, { parseMode: 'HTML' });
        return;
      }

      if (norm.startsWith('exec ')) {
        const cmd = norm.slice(5).trim();
        const params = {
          title: 'tg-switchboard',
          command: cmd,
          keepOpen: false,
          focus: false,
        };
        if (st.targetWorktree) params.worktree = st.targetWorktree;
        const created = await rpc('terminal.create', params, 20000);
        const handle = created.handle || created.terminal || created.id;
        await ctx.reply(`⏳ Menjalankan di Orca (<code>${escapeHtml(handle || 'new')}</code>)...`, {
          parseMode: 'HTML',
        });
        if (handle) {
          await new Promise((r) => setTimeout(r, 2500));
          try {
            const readRes = await rpc('terminal.read', { terminal: handle, limit: 80, screen: true });
            const out = (readRes.output || readRes.text || readRes.screen || '').trim().slice(-3200);
            if (out) await ctx.reply(`<pre>${escapeHtml(out)}</pre>`, { parseMode: 'HTML' });
          } catch {}
        }
        return;
      }

      if (!st.targetTerminal) {
        await ctx.reply(
          'Belum ada terminal Orca yang dipilih. Ketik <code>terminals</code> untuk melihat daftar, lalu <code>use &lt;handle&gt;</code> (atau pakai <code>exec &lt;cmd&gt;</code>).',
          { parseMode: 'HTML' }
        );
        return;
      }

      await rpc('terminal.send', {
        terminal: st.targetTerminal,
        text,
        enter: true,
        client: { id: 'tg-switchboard', type: 'desktop' },
      });
      await ctx.reply(`✅ Input dikirim ke <code>${escapeHtml(st.targetTerminal)}</code>. Ketik <code>read ${escapeHtml(st.targetTerminal)}</code> untuk melihat hasilnya.`, {
        parseMode: 'HTML',
      });
    },
  };
}
