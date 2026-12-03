#!/usr/bin/env node
'use strict';

/*
 * Wanchain validator monitor.
 *
 *   node bin/monitor.js --net mainnet|testnet|pluto [--once] [--dry-run] [--report-now] [--rpc URL[,URL]]
 *
 *   --once        run one tick and exit (with --report-now: one report)
 *   --dry-run     print messages instead of sending them to Telegram
 *   --report-now  send the summary report in this tick, whatever the schedule
 *   --rpc         override the RPC list of the network config
 *   --state-dir   override the state directory (e.g. a scratch dir for tests)
 *   --ping        send one test message to the configured Telegram chat / topic and exit
 */

// Prefer IPv4: Node tries every address of a host and uses the first that connects. Behind a TUN
// proxy the local IPv6 connect succeeds at once even when the proxy server has no IPv6, so the
// connection is then reset (ECONNRESET). Putting IPv4 first makes Node connect over IPv4.
require('node:dns').setDefaultResultOrder('ipv4first');

const { loadConfig, parseArgs } = require('../src/config');
const { Monitor, VERSION } = require('../src/scheduler');

function stamp() {
  return new Date().toISOString();
}

const log = {
  info: (...a) => console.log(stamp(), ...a),
  warn: (...a) => console.warn(stamp(), ...a),
  error: (...a) => console.error(stamp(), ...a),
};

async function main() {
  const args = parseArgs();
  const net = String(args.net || '').toLowerCase();
  if (!net) throw new Error('usage: node bin/monitor.js --net mainnet|testnet [--once] [--dry-run] [--report-now]');
  const overrides = {};
  if (args.rpc) overrides.rpc = String(args.rpc).split(',').map((s) => s.trim()).filter(Boolean);
  if (args.stateDir) overrides.stateDir = String(args.stateDir);
  const cfg = loadConfig(net, overrides);
  if (args.rpc) cfg.rpc = overrides.rpc; // the CLI wins over RPC_<NET>
  if (args.once) cfg.startupNotice = false;

  const m = new Monitor(cfg, { dryRun: !!args.dryRun, log });
  const { chainId } = await m.chain.params();
  if (cfg.chainId && chainId !== cfg.chainId) throw new Error(`${m.client.target} has chain id ${chainId}, expected ${cfg.chainId} for ${net}`);
  log.info(`[${net}] monitor v${VERSION} chain id ${chainId} via ${m.client.target}, telegram ${m.tg.route}${args.dryRun ? ' (dry run)' : ''}`);

  if (args.ping) {
    // check the Telegram settings: one test message to the configured chat / topic
    if (!cfg.telegram.token || !cfg.telegram.chatId) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set in .env');
    const now = await m.chain.now();
    await m.send(`${m.fmt.head('测试消息')}\n监控配置正常，epoch ${now.epoch}，块 ${now.head}`);
    log.info(`[${net}] test message sent to chat ${cfg.telegram.chatId}${cfg.telegram.threadId ? ` topic ${cfg.telegram.threadId}` : ''}`);
    m.client.close();
    return;
  }
  if (args.once) {
    const r = await m.tick({ forceReport: !!args.reportNow });
    m.client.close();
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (args.reportNow) await m.tick({ forceReport: true });

  const stop = () => {
    log.info(`[${net}] stopping`);
    m.stop();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await m.loop();
}

process.on('unhandledRejection', (e) => {
  log.error('unhandled rejection:', e && (e.stack || e));
  process.exit(1); // pm2 restarts the process
});

main().catch((e) => {
  log.error(e.stack || e.message || e);
  process.exit(1);
});
