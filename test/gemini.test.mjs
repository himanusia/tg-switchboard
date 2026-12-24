import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGeminiAdapter } from '../src/adapters/gemini.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for gemini-desktop-ctl whose `status` is slow, like the real one. */
function fakeCtl(t, { approval = null, slowMs = 500 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.log');
  const bin = path.join(dir, 'ctl');
  const status = { activeChat: { title: 'Alpha' }, approvalPending: Boolean(approval), approvalButtons: approval ? [{ label: 'Allow once' }] : [], approvalRequest: approval };
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'list-chats') console.log(JSON.stringify({ ok: true, chats: [{ title: 'Alpha', selected: true, state: null }] }));
else if (args[0] === 'status') setTimeout(() => console.log(${JSON.stringify(JSON.stringify(status))}), ${slowMs});
else console.log(JSON.stringify({ ok: true, windowTitle: 'Alpha', clicked: { label: 'Allow once' } }));
`,
    { mode: 0o755 }
  );
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}

function start(t, ctl) {
  const sent = [];
  const telegram = { sendMessage: async (text, opts) => void sent.push({ text, ...opts }), answerCallbackQuery: async () => {} };
  const adapter = createGeminiAdapter({ cliBin: ctl.bin, watchdog: { enabled: true, intervalMs: 50 } });
  adapter.startBackground({ route: { id: 'gemini', threadId: 1 }, telegram, log: () => {} });
  t.after(() => adapter.stopBackground());
  return { adapter, telegram, sent };
}

test('the watchdog does not block the daemon while Gemini is being read', async (t) => {
  start(t, fakeCtl(t));
  let last = Date.now();
  let worst = 0;
  const timer = setInterval(() => {
    worst = Math.max(worst, Date.now() - last);
    last = Date.now();
  }, 10);
  await sleep(1500);
  clearInterval(timer);
  assert.ok(worst < 400, `event loop stood still for ${worst} ms`);
});

test('the watchdog reads the whole window once while the sidebar stays the same', async (t) => {
  const ctl = fakeCtl(t, { slowMs: 0 });
  start(t, ctl);
  const count = (name) => ctl.calls().filter((c) => c[0] === name).length;
  for (let i = 0; i < 200 && count('list-chats') < 4; i++) await sleep(50);
  assert.ok(count('list-chats') >= 4);
  assert.equal(count('status'), 1);
});

test('an ACC tap approves the request that was shown', async (t) => {
  const ctl = fakeCtl(t, { slowMs: 0, approval: { id: 'abc123', context: 'Allow access to notes?' } });
  const { adapter, telegram, sent } = start(t, ctl);
  for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
  assert.match(sent[0].text, /Allow access to notes\?/);
  const data = sent[0].replyMarkup.inline_keyboard[0][0].callback_data;
  await adapter.handleCallback({ data, telegram, cb: { id: 'x' } });
  const approve = ctl.calls().find((c) => c[0] === 'approve');
  assert.deepEqual(approve, ['approve', 'Alpha', '--yes', '--request', 'abc123', '--json']);
});
