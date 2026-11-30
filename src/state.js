'use strict';

/*
 * Persistent monitor state, one JSON file per network (data/state-<net>.json), written atomically
 * (temp file + rename) so a restart by pm2 resumes from the last cursor without re-sending events.
 *
 *   forks         { dleqV2: {...entry}, accountability: {...entry} }   fork entries already announced
 *   boundary      last accountability boundary epoch whose events were processed
 *   exitsBlock    last block scanned for staking exit logs
 *   sent          { key: unixSec }   event keys already sent (pruned after 30 days)
 *   pending       events found since the last report (shown in the next report)
 *   lastReportAt  unix seconds of the last periodic report
 *   cqLevel       last chain-quality level alerted on
 *   stakers       last staker snapshot { address: { nextLockEpochs, clients: {addr: quitEpoch}, partners: {addr: renewal} } }
 *   rpcDown       true while an RPC outage alert is open
 */

const fs = require('fs');
const path = require('path');

const KEEP_SENT_SEC = 30 * 86400;

class State {
  constructor(dir, net) {
    this.file = path.join(dir, `state-${net}.json`);
    fs.mkdirSync(dir, { recursive: true });
    this.data = {
      forks: {},
      boundary: null,
      exitsBlock: null,
      sent: {},
      pending: [],
      lastReportAt: 0,
      cqLevel: null,
      stakers: null,
      rpcDown: false,
    };
    if (fs.existsSync(this.file)) {
      try {
        Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8')));
      } catch (e) {
        // keep a copy of the unreadable file and start fresh
        fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
      }
    }
  }

  get(k) {
    return this.data[k];
  }

  set(k, v) {
    this.data[k] = v;
  }

  wasSent(key) {
    return Object.prototype.hasOwnProperty.call(this.data.sent, key);
  }

  markSent(key) {
    this.data.sent[key] = Math.floor(Date.now() / 1000);
  }

  // Queue events for the next report (deduplicated by key).
  addPending(events) {
    const have = new Set(this.data.pending.map((e) => e.key));
    for (const e of events) if (!have.has(e.key)) this.data.pending.push(e);
  }

  takePending() {
    const p = this.data.pending;
    this.data.pending = [];
    return p;
  }

  save() {
    const now = Math.floor(Date.now() / 1000);
    for (const [k, t] of Object.entries(this.data.sent)) if (now - t > KEEP_SENT_SEC) delete this.data.sent[k];
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { State };
