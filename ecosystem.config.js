'use strict';

// pm2 processes: one monitor per network.
//   npx pm2 start ecosystem.config.js            start both
//   npx pm2 start ecosystem.config.js --only wan-monitor-testnet
// Telegram settings come from .env (read by the program itself, not stored in the pm2 dump).

const path = require('path');

const NETS = ['mainnet', 'testnet'];

module.exports = {
  apps: NETS.map((net) => ({
    name: `wan-monitor-${net}`,
    script: path.join(__dirname, 'bin', 'monitor.js'),
    args: ['--net', net],
    cwd: __dirname,
    autorestart: true,
    max_restarts: 50,
    min_uptime: '30s',
    restart_delay: 10000,
    exp_backoff_restart_delay: 1000,
    max_memory_restart: '300M',
    kill_timeout: 5000,
    out_file: path.join(__dirname, 'logs', `${net}.out.log`),
    error_file: path.join(__dirname, 'logs', `${net}.err.log`),
    merge_logs: true,
    time: true,
    env: { NODE_ENV: 'production' },
  })),
};
