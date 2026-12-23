import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.config', 'tg-switchboard');
export const DEFAULT_CONFIG_FILE = path.join(DEFAULT_CONFIG_DIR, 'config.json');
export const DEFAULT_STATE_FILE = path.join(DEFAULT_CONFIG_DIR, 'state.json');

export function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function readEnvFileValue(filePath, key) {
  const resolved = expandHome(filePath);
  if (!resolved || !fs.existsSync(resolved)) return '';
  try {
    const lines = fs.readFileSync(resolved, 'utf8').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith(`${key}=`)) {
        let val = line.slice(key.length + 1).trim();
        if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
          val = val.slice(1, -1);
        }
        return val;
      }
    }
  } catch {}
  return '';
}

export function readJsonSecret(filePath, key) {
  const resolved = expandHome(filePath);
  if (!resolved || !fs.existsSync(resolved)) return '';
  try {
    const data = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (Array.isArray(data)) {
      const hit = data.find((x) => x && (x.key === key || x.name === key));
      return hit?.value ? String(hit.value).trim() : '';
    }
    if (data && typeof data === 'object') {
      if (data.secrets && typeof data.secrets === 'object' && data.secrets[key]) {
        return String(data.secrets[key]).trim();
      }
      if (data[key]) return String(data[key]).trim();
    }
  } catch {}
  return '';
}

export function resolveSecret(key, { envFiles = [], jsonSecretFiles = [] } = {}) {
  if (!key) return '';
  if (process.env[key]) return String(process.env[key]).trim();
  for (const ef of envFiles) {
    const v = readEnvFileValue(ef, key);
    if (v) return v;
  }
  for (const jf of jsonSecretFiles) {
    const v = readJsonSecret(jf, key);
    if (v) return v;
  }
  return '';
}

export function loadConfig(configPath = process.env.TG_SWITCHBOARD_CONFIG || DEFAULT_CONFIG_FILE) {
  const resolved = expandHome(configPath);
  let raw = {};
  if (fs.existsSync(resolved)) {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  }

  const tgCfg = raw.telegram || {};
  const envFiles = tgCfg.envFiles || [path.join(DEFAULT_CONFIG_DIR, 'env')];
  const jsonSecretFiles = tgCfg.jsonSecretFiles || [];

  const token =
    tgCfg.token ||
    resolveSecret(tgCfg.tokenEnv || 'TELEGRAM_BOT_TOKEN', { envFiles, jsonSecretFiles });
  const chatId =
    tgCfg.chatId ||
    resolveSecret(tgCfg.chatIdEnv || 'TELEGRAM_CHAT_ID', { envFiles, jsonSecretFiles }) ||
    resolveSecret('TELEGRAM_HOME_CHANNEL', { envFiles, jsonSecretFiles });
  const allowedRaw =
    tgCfg.allowedUsers ||
    resolveSecret(tgCfg.allowedUsersEnv || 'TELEGRAM_ALLOWED_USERS', { envFiles, jsonSecretFiles });

  const allowedUsers = new Set(
    (Array.isArray(allowedRaw) ? allowedRaw : String(allowedRaw || '').split(/[,\s]+/))
      .map((s) => String(s).trim())
      .filter(Boolean)
  );

  return {
    configPath: resolved,
    statePath: expandHome(raw.statePath || DEFAULT_STATE_FILE),
    topicsCachePath: expandHome(raw.topicsCachePath || path.join(os.homedir(), '.config', 'tg-notify', 'topics.json')),
    telegram: {
      token,
      chatId: chatId ? String(chatId) : '',
      allowedUsers,
      pollTimeoutSec: Number(tgCfg.pollTimeoutSec || 20),
    },
    bus: {
      enabled: raw.bus?.enabled !== false,
      host: raw.bus?.host || '127.0.0.1',
      port: Number(raw.bus?.port ?? 18790),
    },
    defaultRoute: raw.defaultRoute || '',
    routes: Array.isArray(raw.routes) ? raw.routes : [],
  };
}

export function loadState(statePath) {
  try {
    if (fs.existsSync(statePath)) {
      return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    }
  } catch {}
  return { offset: 0, topics: {}, adapterState: {} };
}

export function saveState(statePath, state) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch {}
}
