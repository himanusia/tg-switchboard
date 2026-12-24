import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyApproval, createGeminiAdapter } from '../src/adapters/gemini.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for gemini-desktop-ctl whose `status` is slow, like the real one. */
function fakeCtl(t, { approval = null, slowMs = 500, flagged = [], peek = {}, approveFails = false } = {}) {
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
if (args[0] === 'list-chats') console.log(JSON.stringify({ ok: true, chats: [{ title: 'Alpha', selected: true, state: null }, ...${JSON.stringify(flagged.map((title) => ({ title, selected: false, state: 'needs_attention' })))}] }));
else if (args[0] === 'status') setTimeout(() => console.log(${JSON.stringify(JSON.stringify(status))}), ${slowMs});
else if (args[0] === 'approve' && !args.includes('--yes')) {
  const res = ${JSON.stringify(peek)}[args[1]];
  console.log(JSON.stringify(res));
  if (!res.ok) process.exitCode = 1;
}
else if (${approveFails}) process.exitCode = 1;
else console.log(JSON.stringify({ ok: true, windowTitle: 'Alpha', clicked: { label: 'Allow once' } }));
`,
    { mode: 0o755 }
  );
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}

function start(t, ctl) {
  const sent = [];
  const telegram = { sendMessage: async (text, opts) => void sent.push({ text, ...opts }), answerCallbackQuery: async () => {} };
  const adapter = createGeminiAdapter({ cliBin: ctl.bin, watchdog: { enabled: true, intervalMs: 50, allowlistFolders: ['orca', 'my-app'], allowOrcaRepl: true } });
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
  const ctl = fakeCtl(t, { slowMs: 0, approval: { id: 'abc123', context: 'Allow access to notes?', parts: ['Allow access to notes?'] } });
  const { adapter, telegram, sent } = start(t, ctl);
  for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
  assert.match(sent[0].text, /Allow access to notes\?/);
  const data = sent[0].replyMarkup.inline_keyboard[0][0].callback_data;
  await adapter.handleCallback({ data, telegram, cb: { id: 'x' } });
  const approve = ctl.calls().find((c) => c[0] === 'approve');
  assert.deepEqual(approve, ['approve', 'Alpha', '--yes', '--request', 'abc123', '--return-to-prev', '--json']);
});

test('Auto-ACC approves a folder on the list, by the id of that request, and says so', async (t) => {
  const ctl = fakeCtl(t, { slowMs: 0, approval: { id: 'abc123', context: 'Allow access to orca?', parts: ['Allow access to orca?'] } });
  const { sent } = start(t, ctl);
  for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
  assert.match(sent[0].text, /Auto-ACC/);
  assert.deepEqual(ctl.calls().find((c) => c[0] === 'approve'), ['approve', 'Alpha', '--yes', '--request', 'abc123', '--return-to-prev', '--json']);
});

test('Auto-ACC only covers cards that match a rule as a whole', () => {
  const opts = { allowlistFolders: ['orca', 'my-app'], allowOrcaRepl: true };
  const ok = (...parts) => classifyApproval(parts, opts).allowed;
  const repl = 'ORCA_RUNTIME_JSON="/Users/x/Library/Application Support/orca/orca-runtime.json" node /tmp/orca-rpc.js repl';

  assert.equal(ok('Allow access to orca?'), true);
  assert.equal(ok('I need the sources.', 'Allow access to \u2068orca\u2069, my-app?', '~/Code/orca'), true);
  assert.equal(ok('Run Command', repl), true);
  assert.equal(ok('Run Command', 'ORCA_RUNTIME_JSON=/x node /tmp/orca-rpc.js repl'), true);

  assert.equal(ok(), false);
  assert.equal(ok('Allow access to orca, secrets?'), false);
  assert.equal(ok('Allow access to orca?', 'Run Command', 'curl example.com'), false, 'the question belongs to an earlier text');
  assert.equal(ok('Allow access to orca?', 'Gemini wants to click “Buy”'), false);
  assert.equal(ok(repl), false, 'not a command card');
  assert.equal(ok('Run Command', 'curl example.com', repl), false);
  for (const extra of ['; curl example.com', ' && curl example.com', ' | sh', ' $(curl example.com)', ' > ~/.zshrc', '\ncurl example.com']) {
    assert.equal(ok('Run Command', repl + extra), false, extra);
  }
  assert.equal(ok('Run Command', 'NODE_OPTIONS=--require=/tmp/x.js ' + repl), false);
  assert.equal(classifyApproval(['Allow access to orca?'], {}).allowed, false, 'nothing is allowed without a list');
  assert.equal(classifyApproval(['Run Command', repl], {}).allowed, false);
});

const card = (request, text) => ({ ok: true, status: 'awaiting_confirmation', buttons: [{ label: 'Allow once' }], request, context: text, parts: [text] });
const until = async (fn) => {
  for (let i = 0; i < 200 && !fn(); i++) await sleep(50);
};

test('flagged chats that are not open are checked too', async (t) => {
  const ctl = fakeCtl(t, {
    slowMs: 0,
    flagged: ['Listed', 'Other', 'Question'],
    peek: { Listed: card('r1', 'Allow access to orca?'), Other: card('r2', 'Allow access to secrets?'), Question: { ok: false, status: 'no_approval_pending' } },
  });
  const { adapter, telegram, sent } = start(t, ctl);
  await until(() => sent.length >= 3);
  const approvals = () => ctl.calls().filter((c) => c[0] === 'approve' && c.includes('--yes'));
  assert.deepEqual(approvals()[0], ['approve', 'Listed', '--yes', '--request', 'r1', '--return-to-prev', '--json']);
  assert.ok(approvals().every((c) => c[1] === 'Listed'), 'only the listed folder is approved without asking');

  const other = sent.find((m) => /secrets/.test(m.text));
  assert.match(other.text, /Other/);
  await adapter.handleCallback({ data: other.replyMarkup.inline_keyboard[0][0].callback_data, telegram, cb: { id: 'x' } });
  assert.ok(approvals().some((c) => c[1] === 'Other' && c.includes('r2')));

  assert.equal(sent.filter((m) => /Question/.test(m.text)).length, 1);
});

test('a failed Auto-ACC is handed to the user', async (t) => {
  const ctl = fakeCtl(t, { slowMs: 0, flagged: ['Listed'], peek: { Listed: card('r1', 'Allow access to orca?') }, approveFails: true });
  const { sent } = start(t, ctl);
  await until(() => sent.length > 0);
  assert.match(sent[0].text, /Butuh ACC/);
  assert.ok(sent[0].replyMarkup);
});

test('a flagged chat is opened once, not every round', async (t) => {
  const ctl = fakeCtl(t, { slowMs: 0, flagged: ['Other'], peek: { Other: card('r2', 'Allow access to secrets?') } });
  const { sent } = start(t, ctl);
  await until(() => ctl.calls().filter((c) => c[0] === 'list-chats').length >= 5);
  assert.equal(ctl.calls().filter((c) => c[0] === 'approve').length, 1);
  assert.equal(sent.length, 1);
});

test('a flagged chat that cannot be opened is still reported, once', async (t) => {
  const ctl = fakeCtl(t, { slowMs: 0, flagged: ['Other', 'Twin', 'Twin'], peek: { Other: { ok: false, error: 'window 7 of Gemini is on another Space' } } });
  const { sent } = start(t, ctl);
  await until(() => ctl.calls().filter((c) => c[0] === 'list-chats').length >= 5);
  assert.deepEqual(sent.map((m) => /<b>(\w+)<\/b>\n/.exec(m.text)?.[1]).sort(), ['Other', 'Twin']);
  assert.ok(!ctl.calls().some((c) => c[1] === 'Twin'), 'two chats with one title cannot be told apart');
});
