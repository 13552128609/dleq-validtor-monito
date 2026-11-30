'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Interface, zeroPadValue } = require('ethers');

const R = require('../src/rules');
const { toEvent } = require('../src/collectors/accountability');
const { decodeLog, TOPICS, STAKING } = require('../src/collectors/exits');
const { levelOf, atOrBelow } = require('../src/collectors/chainQuality');
const { Telegram } = require('../src/notify/telegram');
const { Formatter } = require('../src/report/format');
const { loadConfig } = require('../src/config');

const P = loadConfig('testnet').accountabilityParams;

function status(over = {}) {
  return {
    LastActiveEpoch: 100, JailUntilEpoch: 0, CumulativeJailEpochs: 0, LastJailEndEpoch: 0, JailCount: 0, IdleJailCount: 0,
    JailReason: 0, LastDecayEpoch: 90, Evicted: false, CurrentBlocks: 0, CurrentRP: 0,
    Ring: Array.from({ length: R.RING_SIZE }, () => ({ Epoch: 0, ExpectedBlocksScaled: 0, ActualBlocks: 0, ExpectedRPScaled: 0, ActualRP: 0 })),
    EvictedEpoch: 0, EvictedUntilEpoch: 0, EvictionCount: 0, ...over,
  };
}
const rec = (st, e, expB, actB, expRP, actRP) => {
  st.Ring[e % R.RING_SIZE] = { Epoch: e, ExpectedBlocksScaled: expB * R.SCALE, ActualBlocks: actB, ExpectedRPScaled: expRP * R.SCALE, ActualRP: actRP };
};

test('rules: fast idle jails a fully offline validator after one epoch', () => {
  const st = status({ LastActiveEpoch: 98 });
  rec(st, 99, 80, 0, 1, 0);
  assert.deepStrictEqual(R.decide(st, 100, P), { action: R.JAIL, rule: 'fastIdle' });
});

test('rules: fast idle on the second idle jail evicts (IdleEvictJailCount=2 on testnet)', () => {
  const st = status({ LastActiveEpoch: 98, IdleJailCount: 1 });
  rec(st, 99, 80, 0, 1, 0);
  assert.strictEqual(R.decide(st, 100, P).action, R.EVICT);
});

test('rules: low block ratio over the fast window jails', () => {
  const st = status({ LastActiveEpoch: 99 });
  rec(st, 98, 20, 2, 1, 1);
  rec(st, 99, 20, 3, 1, 1);
  assert.deepStrictEqual(R.decide(st, 100, P), { action: R.JAIL, rule: 'fastBlocks' });
});

test('rules: healthy validator is left alone', () => {
  const st = status({ LastActiveEpoch: 99 });
  for (let e = 96; e < 100; e++) rec(st, e, 20, 19, 2, 2);
  assert.strictEqual(R.decide(st, 100, P).action, R.NONE);
});

test('rules: jail served -> unjail, or evict when the points reached EvictPoints', () => {
  assert.strictEqual(R.decide(status({ JailUntilEpoch: 100, CumulativeJailEpochs: 3 }), 100, P).action, R.UNJAIL);
  assert.deepStrictEqual(R.decide(status({ JailUntilEpoch: 100, CumulativeJailEpochs: 6 }), 100, P), { action: R.EVICT, rule: 'pointsAtExpiry' });
  assert.strictEqual(R.decide(status({ JailUntilEpoch: 101, CumulativeJailEpochs: 6 }), 100, P).action, R.NONE);
});

test('rules: an offense that reaches EvictPoints evicts at once', () => {
  const st = status({ LastActiveEpoch: 98, CumulativeJailEpochs: 3, LastDecayEpoch: 99 });
  rec(st, 99, 80, 0, 1, 0);
  st.IdleJailCount = 0;
  // fastIdle with IdleJailCount 0 is a jail, but 3 + 3 points >= 6 -> evict
  assert.strictEqual(R.decide(st, 100, P).action, R.EVICT);
});

test('rules: jail duration doubles up to the max', () => {
  assert.strictEqual(R.jailDuration(status({ JailCount: 0 }), P), 2);
  assert.strictEqual(R.jailDuration(status({ JailCount: 1 }), P), 4);
  assert.strictEqual(R.jailDuration(status({ JailCount: 5 }), P), 12);
});

test('accountability: API event -> monitor event', () => {
  const e = toEvent(831373, {
    kind: 'jail', address: '0x99FC000000000000000000000000000000000001', rule: 'fastIdle', fastIdle: true, accountedEpoch: 831372,
    jailUntilEpoch: 831375, jailCount: 1, idleJailCount: 1, cumulativeJailEpochs: 3, evictionCount: 0, evictedUntilEpoch: 0,
    expectedBlocksScaled: 78500000, actualBlocks: 0, expectedRPScaled: 3000000, actualRP: 0, weight: '0x0', refund: '0x0',
  });
  assert.strictEqual(e.key, 'acc:831373:jail:0x99fc000000000000000000000000000000000001');
  assert.deepStrictEqual([e.jailUntil, e.points, e.blocks.expected, e.rp.expected], [831375, 3, 78.5, 3]);
});

test('exits: decode stakeUpdate(0), delegateOut, partnerIn(renewal=false); ignore others', () => {
  const I = new Interface([
    'event stakeUpdate(address indexed sender, address indexed posAddress, uint indexed lockEpoch)',
    'event delegateOut(address indexed sender, address indexed posAddress)',
    'event partnerIn(address indexed sender, address indexed posAddress, uint indexed value, bool renewal)',
  ]);
  const a = '0x1111111111111111111111111111111111111111';
  const v = '0x2222222222222222222222222222222222222222';
  const log = (name, args) => ({ address: STAKING, ...I.encodeEventLog(name, args), transactionHash: '0xab', blockNumber: '0x10', logIndex: '0x1' });
  assert.strictEqual(decodeLog(log('stakeUpdate', [a, v, 0])).kind, 'validatorExit');
  assert.strictEqual(decodeLog(log('stakeUpdate', [a, v, 30])), null);
  const d = decodeLog(log('delegateOut', [a, v]));
  assert.deepStrictEqual([d.kind, d.sender, d.validator, d.block], ['delegateOut', a, v, 16]);
  assert.strictEqual(decodeLog(log('partnerIn', [a, v, 10n ** 22n, false])).kind, 'partnerExit');
  assert.strictEqual(decodeLog(log('partnerIn', [a, v, 10n ** 22n, true])), null);
  assert.strictEqual(TOPICS.length, 3);
  assert.ok(zeroPadValue(a, 32));
});

test('chain quality levels', () => {
  const th = { min: 500, critical: 618, nonCritical: 800 };
  assert.strictEqual(levelOf(900, th), 'ok');
  assert.strictEqual(levelOf(700, th), 'low');
  assert.strictEqual(levelOf(600, th), 'critical');
  assert.strictEqual(levelOf(400, th), 'belowMin');
  assert.ok(atOrBelow('belowMin', 'critical'));
  assert.ok(!atOrBelow('low', 'critical'));
});

test('telegram: long messages split on lines under the limit', () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
  const parts = Telegram.split(text, 1000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.strictEqual(parts.join('\n'), text);
});

test('format: report title summarises events, escapes HTML, omits empty sections', () => {
  const cfg = loadConfig('testnet');
  const f = new Formatter(cfg);
  const now = { epoch: 20800, slot: 10, head: 1 };
  const addr = '0x99fc000000000000000000000000000000eeff';
  const text = f.report({
    now,
    slotTime: 5,
    events: [
      { key: 'a', type: 'accountability', kind: 'jail', address: addr, rule: 'fastIdle', epoch: 20800, jailUntil: 20802, points: 3, blocks: { actual: 0, expected: 78.5 }, rp: { actual: 0, expected: 3 }, source: 'api' },
      { key: 'b', type: 'exit', kind: 'delegateOut', sender: addr, validator: addr, amount: 100, exitEpoch: 20803, txHash: '0xab' },
    ],
    cq: { now: 950, min: 940, level: 'ok', slots: 1440, fill: 0.95 },
    forks: [],
    acc: { active: true, warmup: false, accounting: {}, jailed: [{ address: addr, until: 20802 }], evicted: [], risky: [{ address: addr, action: 'evict', rule: 'idle<x>' }], expiring: [] },
    exits: null,
    errors: {},
  });
  const title = text.split('\n')[0];
  assert.match(title, /【测试网】jail 1 · delegateOut 1 · 链质量 95\.0%/);
  assert.match(text, /当前 95\.0%（正常）\n\u3000+2 小时内最低 94\.0%/);
  assert.match(text, /\u3000• jail .*\n\u3000{3}规则：单 epoch 完全空闲（fastIdle）/);
  assert.match(text, /idle&lt;x&gt;/);
  assert.doesNotMatch(text, /待退出/);
  const empty = f.report({ now, slotTime: 5, events: [], cq: { now: 990, min: 990, level: 'ok', slots: 1440, fill: 1 }, forks: [], acc: null, exits: null, errors: {} });
  assert.match(empty.split('\n')[0], /无事件 · 链质量 99\.0%/);
});

test('schedule: daily 12:00 Asia/Shanghai', () => {
  const { latestScheduled, nextScheduled } = require('../src/schedule');
  const tz = 'Asia/Shanghai';
  const at = (iso) => Date.parse(iso);
  // 11:59 Beijing = 03:59Z: the latest 12:00 was yesterday, the next is in one minute
  assert.strictEqual(latestScheduled(at('2026-11-30T03:59:00Z'), ['12:00'], tz), at('2026-11-29T04:00:00Z'));
  assert.strictEqual(nextScheduled(at('2026-11-30T03:59:00Z'), ['12:00'], tz), at('2026-11-30T04:00:00Z'));
  assert.strictEqual(latestScheduled(at('2026-11-30T04:00:00Z'), ['12:00'], tz), at('2026-11-30T04:00:00Z'));
  // 01:00 Beijing (17:00Z of the previous UTC day)
  assert.strictEqual(nextScheduled(at('2026-11-29T17:00:00Z'), ['12:00'], tz), at('2026-11-30T04:00:00Z'));
  assert.throws(() => latestScheduled(0, ['25:00'], tz));
});
