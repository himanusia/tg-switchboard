#!/usr/bin/env node
/**
 * tg-switchboard — Agnostic Telegram Forum Topic Router & Local Event Bus.
 * Owns a single Telegram Bot `getUpdates` connection and routes each Forum Topic
 * (or /<route> prefix) to pluggable adapters (webhook, cli, orca, gemini, ...).
 */
import { loadConfig, loadState, saveState } from '../src/config.mjs';
import { TelegramClient, loadTopicsMap, saveTopicsMap, lookupTopicId, escapeHtml } from '../src/telegram.mjs';
import { SwitchboardRouter, isAuthorized } from '../src/router.mjs';
import { LocalBus } from '../src/bus.mjs';
import { createWebhookAdapter } from '../src/adapters/webhook.mjs';
import { createCliAdapter } from '../src/adapters/cli.mjs';
import { createOrcaAdapter } from '../src/adapters/orca.mjs';
import { createGeminiAdapter } from '../src/adapters/gemini.mjs';

const ADAPTER_FACTORIES = {
  webhook: createWebhookAdapter,
  cli: createCliAdapter,
  orca: createOrcaAdapter,
  gemini: createGeminiAdapter,
};

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function ensureTopic(telegram, topicsMap, topicsCachePath, state, topicName) {
  if (!topicName) return null;
  let tid = lookupTopicId(state.topics, topicName) || lookupTopicId(topicsMap, topicName);
  if (tid) return tid;

  try {
    const res = await telegram.createForumTopic(topicName);
    if (res.ok && res.result?.message_thread_id) {
      tid = Number(res.result.message_thread_id);
      state.topics[topicName] = tid;
      topicsMap[topicName] = tid;
      saveTopicsMap(topicsCachePath, topicsMap);
      return tid;
    }
  } catch (err) {
    log(`Could not auto-create topic "${topicName}": ${err.message}`);
  }
  return null;
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.telegram.token || !cfg.telegram.chatId) {
    console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID. Check ~/.config/tg-switchboard/config.json.');
    process.exit(1);
  }

  const state = loadState(cfg.statePath);
  if (!state.topics) state.topics = {};
  const persistState = (s = state) => saveState(cfg.statePath, s);

  const telegram = new TelegramClient({
    token: cfg.telegram.token,
    chatId: cfg.telegram.chatId,
  });

  const topicsMap = loadTopicsMap(cfg.topicsCachePath);
  const startedAt = new Date().toISOString();

  let router;
  const bus = cfg.bus.enabled
    ? new LocalBus({
        host: cfg.bus.host,
        port: cfg.bus.port,
        log,
        getStatus: () => ({
          startedAt,
          routes: router ? router.listRoutes() : [],
        }),
        sendToTelegram: async ({ text, topic, threadId, parseMode }) => {
          let tid = threadId ? Number(threadId) : null;
          if (!tid && topic) {
            tid = await ensureTopic(telegram, topicsMap, cfg.topicsCachePath, state, topic);
            persistState();
          }
          return telegram.sendMessage(text, { threadId: tid, parseMode: parseMode || null });
        },
      })
    : null;

  router = new SwitchboardRouter({
    config: cfg,
    telegram,
    state,
    saveState: persistState,
    adapters: ADAPTER_FACTORIES,
    bus,
    log,
  });

  for (const rCfg of cfg.routes) {
    if (rCfg.enabled === false) continue;
    const factory = ADAPTER_FACTORIES[rCfg.adapter];
    if (!factory) {
      log(`Skipping route "${rCfg.id}": unknown adapter "${rCfg.adapter}"`);
      continue;
    }
    const threadId = rCfg.threadId
      ? Number(rCfg.threadId)
      : await ensureTopic(telegram, topicsMap, cfg.topicsCachePath, state, rCfg.topic);
    const instance = factory(rCfg.options || {});
    const entry = {
      id: rCfg.id,
      topic: rCfg.topic || '',
      threadId,
      adapterType: rCfg.adapter,
      instance,
      config: rCfg,
    };
    router.registerRoute(entry);
    if (typeof instance.startBackground === 'function') {
      instance.startBackground({ route: entry, telegram, state, saveState: persistState, log });
    }
  }
  persistState();

  if (bus) {
    await bus.start();
  }

  if (!state.offset) {
    try {
      const init = await telegram.getUpdates({ offset: 0, timeout: 0 });
      if (init.ok && Array.isArray(init.result) && init.result.length > 0) {
        state.offset = init.result[init.result.length - 1].update_id + 1;
        persistState();
      }
    } catch {}
  }

  const routeSummary = router
    .listRoutes()
    .map((r) => `${r.id}(${r.adapter}, thread=${r.threadId || 'dm'})`)
    .join(', ');
  log(`tg-switchboard started | routes: ${routeSummary}`);

  const firstRoute = router.routes.find((r) => r.threadId);
  if (firstRoute) {
    const lines = router.routes.map(
      (r) => `• <b>${escapeHtml(r.id)}</b> (${escapeHtml(r.adapterType)}) → <code>${escapeHtml(r.topic || 'DM')}</code>`
    );
    await telegram
      .sendMessage(
        `🔀 <b>tg-switchboard aktif</b>\n${lines.join('\n')}\n\nKetik <code>/routes</code> kapan saja untuk cek semua koneksi.`,
        { threadId: firstRoute.threadId, parseMode: 'HTML' }
      )
      .catch(() => {});
  }

  process.on('SIGINT', async () => {
    for (const r of router.routes) {
      if (typeof r.instance.stopBackground === 'function') r.instance.stopBackground();
    }
    if (bus) await bus.stop();
    process.exit(0);
  });

  while (true) {
    try {
      const resp = await telegram.getUpdates({
        offset: state.offset,
        timeout: cfg.telegram.pollTimeoutSec,
      });
      if (!resp.ok) {
        log(`getUpdates error: ${resp.description || 'unknown'}`);
        await sleep(5000);
        continue;
      }
      for (const upd of resp.result || []) {
        state.offset = Math.max(state.offset, upd.update_id + 1);
        persistState();
        if (upd.callback_query && isAuthorized(cfg.telegram, upd.callback_query)) {
          router.handleCallback(upd.callback_query).catch((e) => log(`Callback err: ${e.message}`));
        } else if (upd.message && isAuthorized(cfg.telegram, upd.message)) {
          router.handleMessage(upd.message).catch((e) => log(`Message err: ${e.message}`));
        }
      }
    } catch (err) {
      log(`Polling error: ${err.message}`);
      await sleep(3000);
    }
  }
}

main().catch((err) => {
  console.error(`Fatal tg-switchboard error: ${err.message}`);
  process.exit(1);
});
