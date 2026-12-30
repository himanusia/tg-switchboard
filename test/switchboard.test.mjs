import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { SwitchboardRouter, isAuthorized } from '../src/router.mjs';
import { LocalBus } from '../src/bus.mjs';
import { createWebhookAdapter } from '../src/adapters/webhook.mjs';
import { createCliAdapter } from '../src/adapters/cli.mjs';

function makeMockTelegram() {
  const sent = [];
  return {
    sent,
    async sendMessage(text, opts = {}) {
      sent.push({ text, ...opts });
      return { ok: true, result: { message_id: sent.length } };
    },
    async answerCallbackQuery() {
      return { ok: true };
    },
  };
}

test('isAuthorized allows configured chatId or allowedUsers and blocks strangers', () => {
  const cfg = { chatId: '-100123', allowedUsers: new Set(['42']) };
  assert.equal(isAuthorized(cfg, { chat: { id: -100123, type: 'supergroup' }, from: { id: 999 } }), true);
  assert.equal(isAuthorized(cfg, { chat: { id: 777, type: 'private' }, from: { id: 42 } }), true);
  assert.equal(isAuthorized(cfg, { chat: { id: 777, type: 'private' }, from: { id: 999 } }), false);
});

test('SwitchboardRouter routes by Forum Topic threadId, explicit /<route> prefix, and DM fallback', async () => {
  const tg = makeMockTelegram();
  const hits = [];
  const state = { adapterState: {} };
  const router = new SwitchboardRouter({
    config: { defaultRoute: 'orca' },
    telegram: tg,
    state,
    saveState: () => {},
    adapters: {},
    log: () => {},
  });

  router.registerRoute({
    id: 'orca',
    topic: 'Orca Command Center',
    threadId: 101,
    adapterType: 'orca',
    instance: { async handleMessage(ctx) { hits.push(['orca', ctx.text]); } },
  });
  router.registerRoute({
    id: 'gemini',
    topic: 'Gemini Command Center',
    threadId: 202,
    adapterType: 'gemini',
    instance: { async handleMessage(ctx) { hits.push(['gemini', ctx.text]); } },
  });

  await router.handleMessage({ chat: { id: -100, type: 'supergroup' }, message_thread_id: 101, text: 'status' });
  await router.handleMessage({ chat: { id: -100, type: 'supergroup' }, message_thread_id: 202, text: 'halo' });
  await router.handleMessage({ chat: { id: -100, type: 'supergroup' }, message_thread_id: 202, text: '/orca terminals' });
  await router.handleMessage({ chat: { id: 42, type: 'private' }, text: 'worktrees' });
  await router.handleMessage({ chat: { id: -100, type: 'supergroup' }, message_thread_id: 999, text: 'ignore me' });

  assert.deepEqual(hits, [
    ['orca', 'status'],
    ['gemini', 'halo'],
    ['orca', 'terminals'],
    ['orca', 'worktrees'],
  ]);
});

test('webhook adapter forwards payload to local HTTP server and relays reply', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      received.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: `echo:${parsed.text}` }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const tg = makeMockTelegram();
    const adapter = createWebhookAdapter({ url: `http://127.0.0.1:${port}/hook` });
    await adapter.handleMessage({
      route: { id: 'custom' },
      chatId: -100,
      threadId: 55,
      text: 'ping',
      msg: { from: { id: 1 } },
      reply: (t, o) => tg.sendMessage(t, o),
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].text, 'ping');
    assert.equal(tg.sent[0].text, 'echo:ping');
  } finally {
    server.close();
  }
});

test('cli adapter executes configured command with stdin and returns stdout', async () => {
  const tg = makeMockTelegram();
  const adapter = createCliAdapter({
    command: process.execPath,
    args: ['-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write("CLI:"+d.toUpperCase()))'],
  });
  await adapter.handleMessage({
    route: { id: 'cli-test' },
    chatId: 1,
    threadId: 2,
    text: 'hello',
    reply: (t, o) => tg.sendMessage(t, o),
  });
  assert.equal(tg.sent[0].text, 'CLI:HELLO');
});

test('LocalBus serves /health, /routes, and POST /send', async () => {
  const sent = [];
  const bus = new LocalBus({
    host: '127.0.0.1',
    port: 0,
    log: () => {},
    getStatus: () => ({ routes: [{ id: 'orca', adapter: 'orca' }] }),
    sendToTelegram: async (p) => {
      sent.push(p);
      return { ok: true };
    },
  });
  await bus.start();
  try {
    const health = await fetch(`http://127.0.0.1:${bus.port}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.routes[0].id, 'orca');

    const sendRes = await fetch(`http://127.0.0.1:${bus.port}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Orca Command Center', text: 'hello bus' }),
    }).then((r) => r.json());
    assert.equal(sendRes.ok, true);
    assert.equal(sent[0].text, 'hello bus');
  } finally {
    await bus.stop();
  }
});

test('a tick button flips between ⬜ and ✅, keeps its neighbours, and remembers the state', async () => {
  const state = {};
  let saved = 0;
  const edits = [];
  const telegram = {
    async answerCallbackQuery() {
      return { ok: true };
    },
    async editReplyMarkup(id, markup) {
      edits.push(markup.inline_keyboard);
      return { ok: true };
    },
  };
  const router = new SwitchboardRouter({ telegram, state, saveState: () => saved++, log: () => {} });
  const copy = { text: 'Copy', copy_text: { text: 'x' } };
  const tap = (text) =>
    router.handleCallback({
      id: '1',
      data: 'tick:video:a',
      message: { message_id: 7, chat: { id: -1 }, reply_markup: { inline_keyboard: [[copy], [{ text, callback_data: 'tick:video:a' }]] } },
    });
  await tap('⬜ Uploaded');
  assert.equal(edits[0][1][0].text, '✅ Uploaded');
  assert.deepEqual(edits[0][0][0], copy);
  assert.ok(state.ticks['video:a']);
  await tap('✅ Uploaded');
  assert.equal(edits[1][1][0].text, '⬜ Uploaded');
  assert.equal(state.ticks['video:a'], undefined);
  assert.equal(saved, 2);
});
