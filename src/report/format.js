'use strict';

/*
 * Chinese Telegram messages (HTML parse mode). Every message: one bold title line that only
 * summarises the events, then one line per item; empty sections are left out.
 */

const { RULE_TEXT } = require('../rules');
const { LEVEL_TEXT } = require('../collectors/chainQuality');

// chain quality is per mille on chain (995 = 99.5%)
const pct = (permille) => `${(permille / 10).toFixed(1)}%`;
const IND1 = '\u3000'; // full-width space: one indent level
const IND2 = '\u3000\u3000\u3000';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ACC_KIND = {
  jail: 'jail',
  unjail: 'unjail',
  evict: 'evict',
  jailCapped: 'jail 超上限未执行',
  evictCapped: 'evict 超上限改为 jail',
  evictFailed: 'evict 退款失败',
  breakerSkipped: '断路器跳过',
};
const EXIT_KIND = {
  validatorExit: 'validator 退出',
  delegateOut: 'delegateOut',
  partnerExit: 'partner 退出',
  validatorGone: 'validator 离开质押列表',
};

class Formatter {
  constructor(cfg) {
    this.cfg = cfg;
    this.tz = cfg.timezone || 'Asia/Shanghai';
  }

  head(title) {
    return `<b>【${esc(this.cfg.label)}】${esc(title)}</b>`;
  }

  time(unixSec) {
    return new Date(unixSec * 1000).toLocaleString('zh-CN', { timeZone: this.tz, hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  addr(a) {
    if (!a) return '?';
    const name = this.cfg.aliases[a.toLowerCase()] || `${a.slice(0, 6)}…${a.slice(-4)}`;
    const ex = this.cfg.explorer && this.cfg.explorer.address;
    return ex ? `<a href="${esc(ex + a)}">${esc(name)}</a>` : `<code>${esc(name)}</code>`;
  }

  // Start of epoch e as a local date: epoch E starts at unix E x epochSeconds (set by the
  // scheduler from the chain's SlotCount x SlotTime). Falls back to the bare epoch.
  epochDate(e) {
    if (!this.epochSeconds) return `epoch ${e}`;
    const d = new Date(e * this.epochSeconds * 1000);
    const day = d.toLocaleDateString('zh-CN', { timeZone: this.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
    const hm = d.toLocaleTimeString('zh-CN', { timeZone: this.tz, hour12: false, hour: '2-digit', minute: '2-digit' });
    return `${day} ${hm}`;
  }

  tx(h) {
    const ex = this.cfg.explorer && this.cfg.explorer.tx;
    return ex && h ? ` <a href="${esc(ex + h)}">tx</a>` : '';
  }

  static duration(sec) {
    if (sec <= 0) return '即将';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    if (d) return `${d} 天${h ? ` ${h} 小时` : ''}`;
    const m = Math.floor((sec % 3600) / 60);
    return h ? `${h} 小时 ${m} 分` : `${m} 分`;
  }

  static countBy(items, f) {
    const m = new Map();
    for (const x of items) m.set(f(x), (m.get(f(x)) || 0) + 1);
    return m;
  }

  // ---------------- lines ----------------
  // Hierarchy by indentation (Telegram has no font sizes): section titles in bold at the left,
  // items one level in with a bullet, details of an item two levels in. Full-width spaces are kept
  // by Telegram where ordinary leading spaces may be collapsed.

  static item(head, details = []) {
    return [`${IND1}• ${head}`, ...details.filter(Boolean).map((d) => `${IND2}${d}`)];
  }

  // Items with a blank line between them under a bold section title.
  static section(title, items) {
    const out = ['', `<b>${title}</b>`];
    items.forEach((it, i) => out.push(...(i ? [''] : []), ...it));
    return out;
  }

  accItem(e) {
    const kind = ACC_KIND[e.kind] || e.kind;
    const d = [];
    if (e.rule) d.push(`规则：${esc(RULE_TEXT[e.rule] || e.rule)}（${esc(e.rule)}）`);
    const st = [];
    if (e.kind === 'jail' && e.jailUntil) st.push(`jail 至 ${this.epochDate(e.jailUntil)}（epoch ${e.jailUntil}）`);
    if (e.kind === 'evict' && e.evictedUntil) st.push(`冷却至 ${this.epochDate(e.evictedUntil)}（epoch ${e.evictedUntil}）`);
    if (e.points !== undefined && e.points !== null && ['jail', 'evict', 'unjail'].includes(e.kind)) st.push(`积分 ${e.points}/${this.cfg.accountabilityParams.EvictPoints}`);
    if (st.length) d.push(st.join('，'));
    if (e.blocks && ['jail', 'evict', 'jailCapped', 'evictCapped', 'breakerSkipped'].includes(e.kind)) {
      d.push(`epoch ${e.accountedEpoch ?? e.epoch - 1} 出块 ${e.blocks.actual}/${e.blocks.expected.toFixed(1)}${e.rp ? `，RP ${e.rp.actual}/${e.rp.expected.toFixed(1)}` : ''}`);
    }
    return Formatter.item(`${esc(kind)} ${this.addr(e.address)}（epoch ${e.epoch} 边界）`, d);
  }

  exitItem(e) {
    const kind = EXIT_KIND[e.kind] || e.kind;
    if (e.kind === 'validatorGone') return Formatter.item(`${esc(kind)} ${this.addr(e.validator)}`);
    const who = e.kind === 'validatorExit' ? this.addr(e.validator) : `${this.addr(e.sender)} ← ${this.addr(e.validator)}`;
    const d = [];
    const amt = e.amount !== null && e.amount !== undefined ? `${e.amount} WAN` : '';
    const when = e.exitEpoch ? `${this.epochDate(e.exitEpoch)} ${e.kind === 'partnerExit' ? '到期' : '生效'}` : '';
    if (amt || when) d.push([amt, when].filter(Boolean).join('，') + this.tx(e.txHash));
    else if (e.txHash) d.push(this.tx(e.txHash).trim());
    return Formatter.item(`${esc(kind)} ${who}`, d);
  }

  cqItem(cq) {
    const lvl = LEVEL_TEXT[cq.level] || cq.level;
    const d = cq.slots ? [`${Math.round((cq.slots * this.slotTime) / 3600)} 小时内最低 ${pct(cq.min)}，出块率 ${(cq.fill * 100).toFixed(1)}%`] : [];
    return Formatter.item(`当前 ${pct(cq.now)}（${lvl}）`, d);
  }

  forkItem(f) {
    if (!f.active) return Formatter.item(`${esc(f.name)}：还有 ${Formatter.duration(f.secondsLeft)}`, [`${this.time(f.eta)}（epoch ${f.epoch}）`]);
    const d = [`epoch ${f.epoch}，块 ${f.entry.block}`];
    if (f.rb) d.push(f.rb.error ? 'RB 计数读取失败' : `epoch ${f.rb.epoch} RB 有效 dkg1/dkg2/sig = ${f.rb.dkg1}/${f.rb.dkg2}/${f.rb.sig}`);
    return Formatter.item(`${esc(f.name)}：已进入`, d);
  }

  // ---------------- messages ----------------

  titleParts(accEvents, exitEvents) {
    const parts = [];
    for (const [k, n] of Formatter.countBy(accEvents, (e) => e.kind)) parts.push(`${ACC_KIND[k] || k} ${n}`);
    for (const [k, n] of Formatter.countBy(exitEvents, (e) => e.kind)) parts.push(`${EXIT_KIND[k] || k} ${n}`);
    return parts;
  }

  /*
   * r = { now, events: [...pending], cq, forks, acc, exits, errors: { name: message } }
   */
  report(r) {
    this.slotTime = r.slotTime || 5;
    const accEv = r.events.filter((e) => e.type === 'accountability');
    const exitEv = r.events.filter((e) => e.type === 'exit');
    const forkEv = r.events.filter((e) => e.type === 'fork');
    const title = this.titleParts(accEv, exitEv);
    for (const e of forkEv) title.unshift(`进入 ${e.name} 分叉`);
    if (!title.length) title.push('无事件');
    if (r.cq) title.push(`链质量 ${pct(r.cq.now)}`);
    const next = (r.forks || []).find((f) => !f.active);
    if (next) title.push(`${next.name.replace(/\(.*\)/, '')}分叉还有 ${Formatter.duration(next.secondsLeft)}`);

    const L = [this.head(title.join(' · ')), `<i>epoch ${r.now.epoch}/${r.now.slot} · 块 ${r.now.head} · ${this.time(Math.floor(Date.now() / 1000))}</i>`];

    if ((r.forks || []).length) L.push(...Formatter.section('分叉', r.forks.map((f) => this.forkItem(f))));
    if (r.cq) L.push(...Formatter.section('链质量', [this.cqItem(r.cq)]));
    if (accEv.length) L.push(...Formatter.section('问责事件', accEv.map((e) => this.accItem(e))));
    if (exitEv.length) L.push(...Formatter.section('主动退出', exitEv.map((e) => this.exitItem(e))));

    const a = r.acc;
    if (a && a.active) {
      const items = [];
      if (a.warmup) items.push(Formatter.item(`预热中，首个结算 epoch ${a.accounting.FirstAccountedEpoch || '?'}`));
      if (a.jailed.length) items.push(Formatter.item(`jail 中 ${a.jailed.length}`, a.jailed.map((j) => `${this.addr(j.address)} 至 ${this.epochDate(j.until)}`)));
      const cool = a.evicted.filter((e) => e.cooldown);
      if (cool.length) items.push(Formatter.item(`驱逐冷却中 ${cool.length}`, cool.map((e) => `${this.addr(e.address)} 至 ${this.epochDate(e.until)}`)));
      if (a.risky.length) items.push(Formatter.item(`下个边界预测（估算）${a.risky.length}`, a.risky.map((x) => `${this.addr(x.address)} ${x.action}（${esc(RULE_TEXT[x.rule] || x.rule)}）`)));
      if (a.expiring.length) items.push(Formatter.item(`下个边界解禁 ${a.expiring.length}`, a.expiring.map((x) => this.addr(x.address))));
      if (items.length) L.push(...Formatter.section('问责状态', items));
    }

    const x = r.exits;
    if (x && x.pending) {
      const p = x.pending;
      const soonPartners = p.partners.filter((q) => q.exitEpoch <= r.now.epoch + 30);
      const items = [
        ...p.validators.map((v) => Formatter.item(`validator ${this.addr(v.validator)}`, [`${v.amount ?? '?'} WAN，${this.epochDate(v.exitEpoch)} 退出`])),
        ...p.delegators.map((d) => Formatter.item(`delegator ${this.addr(d.delegator)} ← ${this.addr(d.validator)}`, [`${d.amount ?? '?'} WAN，${this.epochDate(d.exitEpoch)} 退出`])),
        ...soonPartners.map((q) => Formatter.item(`partner ${this.addr(q.partner)} ← ${this.addr(q.validator)}`, [`${q.amount ?? '?'} WAN，${this.epochDate(q.exitEpoch)} 到期`])),
      ];
      if (items.length) {
        const shown = items.slice(0, 10);
        if (items.length > 10) shown.push([`${IND1}…另有 ${items.length - 10} 条`]);
        L.push(...Formatter.section(`待退出（validator ${p.validators.length} · delegator ${p.delegators.length} · 30 天内到期 partner ${soonPartners.length}）`, shown));
      }
    }

    const errs = Object.entries(r.errors || {});
    if (errs.length) L.push(...Formatter.section('采集失败', errs.map(([k, v]) => Formatter.item(esc(k), [`<i>${esc(String(v).slice(0, 120))}</i>`]))));
    return L.join('\n');
  }

  forkAlert(e) {
    const d = [`epoch ${e.epoch}，块 ${e.block}，${this.time(e.time)}`, `hash <code>${esc(e.hash)}</code>`];
    if (e.fork === 'accountability') d.push(`首个结算 epoch ${e.epoch + 3}，epoch ${e.epoch + 4} 边界开始出 jail/evict 结果`);
    if (e.late) d.push('<i>（监控启动前已进入）</i>');
    return [this.head(`已进入 ${e.name} 分叉`), '', ...Formatter.item(`${esc(e.name)}`, d)].join('\n');
  }

  accAlert(events) {
    const L = [this.head(`问责：${this.titleParts(events, []).join(' · ')}`)];
    for (const e of events) L.push('', ...this.accItem(e));
    return L.join('\n');
  }

  exitAlert(events) {
    const L = [this.head(`主动退出：${this.titleParts([], events).join(' · ')}`)];
    for (const e of events) L.push('', ...this.exitItem(e));
    return L.join('\n');
  }

  cqAlert(cq, recovered) {
    const lvl = LEVEL_TEXT[cq.level] || cq.level;
    const t = recovered ? `链质量恢复：${pct(cq.now)}（${lvl}）` : `链质量${lvl}：${pct(cq.now)}`;
    const th = this.cfg.chainQuality.thresholds;
    return `${this.head(t)}\nepoch ${cq.epoch}/${cq.slot}，阈值 正常≥${pct(th.nonCritical)} 偏低≥${pct(th.critical)} 危险≥${pct(th.min)}`;
  }

  rpcAlert(down, detail) {
    return down ? `${this.head('RPC 不可用')}\n${esc(detail || '')}` : this.head('RPC 已恢复');
  }

  // startedAt: process start (unix s); shown when the notice goes out later because of send failures
  startup(now, target, version, startedAt) {
    const late = startedAt && Math.floor(Date.now() / 1000) - startedAt > 120 ? `\n启动于 ${this.time(startedAt)}（通知因发送失败延后）` : '';
    return `${this.head('Accountability 监控已启动')}\nepoch ${now.epoch}/${now.slot}，块 ${now.head}，v${esc(version)}\nRPC ${esc(target)}${late}`;
  }
}

module.exports = { Formatter, esc };
