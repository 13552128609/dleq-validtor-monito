'use strict';

/*
 * Configuration: config/default.json deep-merged with config/<net>.json, then environment overrides.
 *
 *   TELEGRAM_BOT_TOKEN            bot token
 *   TELEGRAM_CHAT_ID[_<NET>]      group chat id (the per-network one wins)
 *   TELEGRAM_THREAD_ID[_<NET>]    topic id in a forum group (optional)
 *   TELEGRAM_PROXY                http proxy for api.telegram.org (optional; unset = direct)
 *   RPC_<NET>                     comma-separated RPC list (http(s) URL or IPC path)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_DIR = path.join(ROOT, 'config');

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = isObj(v) && isObj(a[k]) ? deepMerge(a[k], v) : v;
  return out;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// KEY=VALUE lines (optionally "export KEY=VALUE").
function readEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(file);
    return;
  }
  for (const [k, v] of Object.entries(readEnvFile(file))) if (process.env[k] === undefined) process.env[k] = v;
}

const REQUIRED_PARAMS = ['JailBaseEpochs', 'JailMaxEpochs', 'JailPointsPerOffense', 'EvictPoints', 'DecayEpochs', 'DecayAmount',
  'IdleEpochs', 'IdleEvictJailCount', 'FastWindow', 'SemiWindow', 'JailRatioBps', 'IdleExpectedRPMin'];

function loadConfig(net, overrides = {}) {
  loadEnv();
  const file = path.join(CONFIG_DIR, `${net}.json`);
  if (!fs.existsSync(file)) {
    const nets = fs.readdirSync(CONFIG_DIR).filter((f) => f.endsWith('.json') && f !== 'default.json').map((f) => f.slice(0, -5));
    throw new Error(`unknown network "${net}", expected one of: ${nets.join(', ')}`);
  }
  let cfg = deepMerge(readJson(path.join(CONFIG_DIR, 'default.json')), readJson(file));
  cfg = deepMerge(cfg, overrides);

  const NET = net.toUpperCase();
  const env = process.env;
  if (env[`RPC_${NET}`]) cfg.rpc = env[`RPC_${NET}`].split(',').map((s) => s.trim()).filter(Boolean);
  cfg.telegram.token = env.TELEGRAM_BOT_TOKEN || cfg.telegram.token || '';
  cfg.telegram.chatId = env[`TELEGRAM_CHAT_ID_${NET}`] || env.TELEGRAM_CHAT_ID || cfg.telegram.chatId || '';
  // forum group: the topic to post in (the second number of a t.me/c/<chat>/<topic>/<msg> link)
  // optional: set -> api.telegram.org through this http(s) proxy; unset or empty -> direct
  cfg.telegram.proxy = String(env.TELEGRAM_PROXY ?? cfg.telegram.proxy ?? '').trim();
  if (cfg.telegram.proxy && !/^https?:\/\/[^\s/]+/.test(cfg.telegram.proxy)) {
    throw new Error(`TELEGRAM_PROXY "${cfg.telegram.proxy}" must be an http(s) URL, e.g. http://127.0.0.1:7897 (leave it empty for a direct connection)`);
  }
  cfg.telegram.threadId = env[`TELEGRAM_THREAD_ID_${NET}`] || env.TELEGRAM_THREAD_ID || cfg.telegram.threadId || '';

  // pluto: fork epochs come from the test repo's fork-epochs.env
  if (cfg.forksEnvFile && fs.existsSync(cfg.forksEnvFile)) {
    const f = readEnvFile(cfg.forksEnvFile);
    if (!cfg.forks.dleqV2Epoch && f.PLUTO_DLEQV2_EPOCH) cfg.forks.dleqV2Epoch = Number(f.PLUTO_DLEQV2_EPOCH);
    if (!cfg.forks.accountabilityEpoch && f.PLUTO_ACCOUNTABILITY_EPOCH) cfg.forks.accountabilityEpoch = Number(f.PLUTO_ACCOUNTABILITY_EPOCH);
  }

  cfg.stateDir = path.resolve(ROOT, cfg.stateDir);
  cfg.aliases = Object.fromEntries(Object.entries(cfg.aliases || {}).map(([a, n]) => [a.toLowerCase(), n]));
  validate(cfg);
  return cfg;
}

function validate(cfg) {
  const errs = [];
  if (!Array.isArray(cfg.rpc) || !cfg.rpc.length) errs.push('rpc must be a non-empty list');
  if (!Array.isArray(cfg.reportTimes) || !cfg.reportTimes.length) errs.push('reportTimes must list at least one "HH:MM"');
  else {
    try {
      require('./schedule').parseTimes(cfg.reportTimes);
    } catch (e) {
      errs.push(e.message);
    }
  }
  if (!(cfg.reportWindowHours > 0)) errs.push('reportWindowHours must be > 0');
  if (!(cfg.pollIntervalSec > 0)) errs.push('pollIntervalSec must be > 0');
  for (const k of REQUIRED_PARAMS) if (typeof (cfg.accountabilityParams || {})[k] !== 'number') errs.push(`accountabilityParams.${k} missing`);
  if (errs.length) throw new Error(`config/${cfg.name}.json: ${errs.join('; ')}`);
}

// "--key value" / "--flag" / "--no-flag" / "--key=value"
function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    let key = a.slice(2);
    let val;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (key.startsWith('no-')) {
      key = key.slice(3);
      val = false;
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      val = argv[++i];
    } else {
      val = true;
    }
    out[key.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = val;
  }
  return out;
}

module.exports = { ROOT, loadConfig, parseArgs, deepMerge };
