'use strict';

/*
 * Monitor loop. Every pollIntervalSec one tick:
 *   1. fork entries            -> immediate alert (once per fork)
 *   2. accountability events   -> immediate alert, queued for the next report
 *   3. voluntary exits         -> immediate alert, queued for the next report
 *   4. chain quality level     -> alert when it drops to `alertBelow` or worse, and on recovery
 *   (RPC failures are logged; Telegram alerts for them only when rpcFailAlertCount > 0)
 *   5. at the daily reportTimes (e.g. 12:00 in cfg.timezone) the summary report
 * The startup notice is sent at the first tick and retried every tick until it goes through.
 * A failing collector is recorded and shown in the report; it never stops the loop. A cursor only
 * advances after its alert was sent, so an event is never lost and never sent twice.
 */

const { FailoverClient, sleep } = require('./rpc');
const { Chain } = require('./chain');
const { State } = require('./state');
const { Telegram } = require('./notify/telegram');
const { Formatter } = require('./report/format');
const forks = require('./collectors/forks');
const acc = require('./collectors/accountability');
const exits = require('./collectors/exits');
const CQ = require('./collectors/chainQuality');
const { latestScheduled, nextScheduled } = require('./schedule');

const VERSION = require('../package.json').version;
const nowSec = () => Math.floor(Date.now() / 1000);

class Monitor {
  constructor(cfg, { dryRun = false, log = console } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.client = new FailoverClient(cfg.rpc, { timeoutMs: cfg.rpcTimeoutMs });
    this.chain = new Chain(this.client);
    this.state = new State(cfg.stateDir, cfg.name);
    this.tg = new Telegram(cfg.telegram, { dryRun, log });
    this.fmt = new Formatter(cfg);
    this.stopped = false;
    this.lastCqCheck = 0;
    this.latest = {}; // last collector results, reused by the report
    this.startupPending = false; // startup notice not sent yet
    this.startedAt = Math.floor(Date.now() / 1000);
  }

  async send(text) {
    await this.tg.send(text);
  }

  // Send `events` not sent yet with `render`, then mark them sent and queue them for the report.
  async alertNew(events, render) {
    const fresh = events.filter((e) => !this.state.wasSent(e.key));
    if (!fresh.length) return fresh;
    await this.send(render(fresh));
    for (const e of fresh) this.state.markSent(e.key);
    this.state.addPending(fresh);
    this.state.save();
    return fresh;
  }

  async run(name, errors, fn) {
    try {
      return await fn();
    } catch (e) {
      errors[name] = e.message || String(e);
      this.log.error(`[${this.cfg.name}] ${name}: ${e.stack || e.message}`);
      return null;
    }
  }

  // RPC down / recovered alerts; rpcFailAlertCount 0 (the default) turns them off, failures are only logged
  async checkRpc(ok, err) {
    const st = this.state;
    if (!this.cfg.rpcFailAlertCount) {
      if (st.get('rpcDown')) st.set('rpcDown', false);
      return;
    }
    if (ok && st.get('rpcDown')) {
      await this.send(this.fmt.rpcAlert(false));
      st.set('rpcDown', false);
      st.save();
    } else if (!ok && !st.get('rpcDown') && this.client.stats.consecutiveFailures >= this.cfg.rpcFailAlertCount) {
      await this.send(this.fmt.rpcAlert(true, `${this.client.stats.consecutiveFailures} 次连续失败：${err}`));
      st.set('rpcDown', true);
      st.save();
    }
  }

  reportDue() {
    const last = this.state.get('lastReportAt') || 0;
    if (!last) {
      // first start: the first report at the next scheduled time
      this.state.set('lastReportAt', nowSec());
      return false;
    }
    const latest = latestScheduled(Date.now(), this.cfg.reportTimes, this.cfg.timezone);
    return latest !== undefined && latest / 1000 > last;
  }

  async tick({ forceReport = false } = {}) {
    const st = this.state;
    const errors = {};
    let now;
    try {
      now = await this.chain.now();
      this.fmt.epochSeconds = (await this.chain.params()).epochSeconds;
    } catch (e) {
      this.log.error(`[${this.cfg.name}] rpc: ${e.message}`);
      await this.checkRpc(false, e.message).catch((x) => this.log.error(`[${this.cfg.name}] telegram: ${x.message}`));
      return { ok: false };
    }
    await this.checkRpc(true);
    await this.sendStartupNotice(now);

    // 1. forks
    const f = await this.run('分叉', errors, async () => {
      const r = await forks.collect(this.chain, this.cfg, st, now);
      for (const e of r.events) {
        if (st.wasSent(e.key)) continue;
        await this.send(this.fmt.forkAlert(e));
        st.markSent(e.key);
        st.addPending([e]);
      }
      forks.commit(st, r.events);
      st.save();
      return r;
    });
    if (f) {
      // entries committed this tick are now in the state
      for (const x of f.forks) if (x.active && !x.entry) x.entry = (st.get('forks') || {})[x.id];
      this.latest.forks = f.forks;
    }

    // 2. accountability events
    await this.run('问责事件', errors, async () => {
      const r = await acc.collectEvents(this.chain, this.cfg, st, now);
      if (!r.supported) throw new Error(`RPC 节点不支持问责 API (${r.error})`);
      await this.alertNew(r.events, (ev) => this.fmt.accAlert(ev));
      if (r.processedUpTo !== undefined && r.processedUpTo !== null) st.set('boundary', r.processedUpTo);
      const known = new Set(st.get('accAddrs') || []);
      for (const e of r.events) known.add(e.address);
      st.set('accAddrs', [...known]);
      st.save();
    });

    // 3. voluntary exits
    await this.run('主动退出', errors, async () => {
      const r = await exits.collect(this.chain, this.cfg, st, now);
      await this.alertNew(r.events, (ev) => this.fmt.exitAlert(ev));
      st.set('exitsBlock', r.scannedTo);
      st.set('stakers', r.snapshot);
      st.save();
      this.latest.exits = r;
    });

    // 4. chain quality level
    if (forceReport || nowSec() - this.lastCqCheck >= (this.cfg.chainQuality.checkIntervalSec || 300)) {
      await this.run('链质量', errors, async () => {
        const cq = await CQ.collect(this.client, this.cfg, { windowSlots: 0 });
        this.lastCqCheck = nowSec();
        const bar = this.cfg.chainQuality.alertBelow || 'critical';
        const prev = st.get('cqLevel');
        const bad = CQ.atOrBelow(cq.level, bar);
        const wasBad = prev && CQ.atOrBelow(prev, bar);
        if (bad && (!wasBad || CQ.LEVELS.indexOf(cq.level) > CQ.LEVELS.indexOf(prev))) await this.send(this.fmt.cqAlert(cq, false));
        else if (!bad && wasBad) await this.send(this.fmt.cqAlert(cq, true));
        st.set('cqLevel', cq.level);
        st.save();
      });
    }

    // 5. report
    if (forceReport || this.reportDue()) await this.report(now, errors);
    st.save();
    return { ok: true, errors };
  }

  async report(now, errors) {
    const st = this.state;
    const { slotTime } = await this.chain.params();
    const windowSlots = Math.floor((this.cfg.reportWindowHours * 3600) / slotTime);
    const cq = await this.run('链质量', errors, () => CQ.collect(this.client, this.cfg, { windowSlots }));
    const a = await this.run('问责状态', errors, async () => {
      const r = await acc.collectSnapshot(this.chain, this.cfg, st, now);
      if (r.active && !r.supported) throw new Error(`RPC 节点不支持问责 API (${r.error})`);
      return r;
    });
    if (a && a.knownAddrs) st.set('accAddrs', a.knownAddrs);
    const pending = [...(st.get('pending') || [])];
    const text = this.fmt.report({ now, slotTime, events: pending, cq, forks: this.latest.forks, acc: a, exits: this.latest.exits, errors });
    await this.send(text);
    // drop only what this report included (new events may have been queued meanwhile)
    const done = new Set(pending.map((e) => e.key));
    st.set('pending', (st.get('pending') || []).filter((e) => !done.has(e.key)));
    st.set('lastReportAt', nowSec());
    st.save();
  }

  // Startup notice: tried at every tick until sent, like the other alerts; a failure is only logged.
  async sendStartupNotice(now) {
    if (!this.startupPending) return;
    try {
      await this.send(this.fmt.startup(now, this.client.target, VERSION, this.startedAt));
      this.startupPending = false;
    } catch (e) {
      this.log.error(`[${this.cfg.name}] startup notice (retry next tick): ${e.message}`);
    }
  }

  nextReportText() {
    const t = nextScheduled(Date.now(), this.cfg.reportTimes, this.cfg.timezone);
    return t ? new Date(t).toLocaleString('zh-CN', { timeZone: this.cfg.timezone, hour12: false }) : '?';
  }

  async loop() {
    this.log.info(`[${this.cfg.name}] daily report at ${this.cfg.reportTimes.join(', ')} ${this.cfg.timezone}, next ${this.nextReportText()}`);
    this.startupPending = !!this.cfg.startupNotice;
    while (!this.stopped) {
      const t0 = Date.now();
      try {
        const r = await this.tick();
        if (r.ok) this.log.info(`[${this.cfg.name}] tick ok in ${Date.now() - t0}ms${Object.keys(r.errors).length ? ` errors: ${Object.keys(r.errors).join(',')}` : ''}`);
      } catch (e) {
        // a failed alert send: keep the cursors, retry on the next tick
        this.log.error(`[${this.cfg.name}] tick failed: ${e.stack || e.message}`);
      }
      const wait = this.cfg.pollIntervalSec * 1000 - (Date.now() - t0);
      for (let left = Math.max(1000, wait); left > 0 && !this.stopped; left -= 1000) await sleep(Math.min(1000, left));
    }
    this.client.close();
  }

  stop() {
    this.stopped = true;
  }
}

module.exports = { Monitor, VERSION };
