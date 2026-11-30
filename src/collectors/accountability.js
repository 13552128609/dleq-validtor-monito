'use strict';

/*
 * Validator accountability: boundary events, current jail / evict lists, next-boundary prediction.
 * Only the node's pos APIs are used:
 *
 *   pos_getAccountabilityEvents(E)   events of boundary E, read by the node from its posdb:
 *                                    jail / unjail / evict / jailCapped / evictCapped / evictFailed /
 *                                    breakerSkipped, with the rule and the settled duty record.
 *   pos_getValidatorAccounting()     global cursor (Initialized, FirstAccountedEpoch, TotalBlocks ...)
 *   pos_getValidatorStatus(addr)     per-validator status at the head (jail, points, ring, counters)
 *
 * Boundary E (first block of epoch E) settles epoch E-1; its actions take effect from E. The first
 * accounted epoch is A+3 (A = accountability fork epoch), settled at the A+4 boundary.
 * The events are a local record of the RPC node: a node that did not process a boundary itself
 * (e.g. synced from a snapshot) returns an empty list for it, so point `rpc` at a node that follows
 * the chain. A node without these APIs is reported as such.
 */

const R = require('../rules');

const count = (arr) => (arr || []).reduce((m, a) => m.set(a.toLowerCase(), (m.get(a.toLowerCase()) || 0) + 1), new Map());
const lc = (a) => a.toLowerCase();

function toEvent(E, e) {
  return {
    key: `acc:${E}:${e.kind}:${lc(e.address)}`,
    type: 'accountability',
    kind: e.kind,
    address: lc(e.address),
    rule: e.rule || '',
    fastIdle: !!e.fastIdle,
    epoch: E,
    accountedEpoch: e.accountedEpoch,
    jailUntil: e.jailUntilEpoch || 0,
    jailCount: e.jailCount,
    points: e.cumulativeJailEpochs,
    evictedUntil: e.evictedUntilEpoch || 0,
    refund: e.refund ? BigInt(e.refund).toString() : '0',
    blocks: { actual: e.actualBlocks, expected: e.expectedBlocksScaled / R.SCALE },
    rp: { actual: e.actualRP, expected: e.expectedRPScaled / R.SCALE },
  };
}

// Events of boundary E from pos_getAccountabilityEvents.
async function boundaryEvents(chain, E) {
  const list = await chain.call('pos_getAccountabilityEvents', [E]);
  return (list || []).map((e) => toEvent(E, e));
}

const unsupported = (e) => ({ active: true, supported: false, error: e.message, events: [] });

/*
 * Tick part: events of every boundary not processed yet.
 * Returns { active, supported, events, processedUpTo }.
 */
async function collectEvents(chain, cfg, state, now) {
  const A = cfg.forks && cfg.forks.accountabilityEpoch;
  const last = state.get('boundary');
  if (!A || now.epoch < A + 4) return { active: !!A && now.epoch >= A, supported: true, events: [], processedUpTo: last };
  let E = last === null || last === undefined ? now.epoch : last + 1;
  E = Math.max(E, A + 4);
  const events = [];
  let processed = last;
  for (let n = 0; E <= now.epoch && n < (cfg.accountability.maxBoundariesPerTick || 3); E++, n++) {
    try {
      events.push(...(await boundaryEvents(chain, E)));
    } catch (e) {
      if (e.notSupported) return { ...unsupported(e), processedUpTo: last };
      throw e;
    }
    processed = E;
  }
  return { active: true, supported: true, events, processedUpTo: processed };
}

/*
 * Report part: accounting cursor, current jail / evict / cooldown lists, prediction.
 */
async function collectSnapshot(chain, cfg, state, now) {
  const A = cfg.forks && cfg.forks.accountabilityEpoch;
  const p = cfg.accountabilityParams;
  if (!A || now.epoch < A) return { active: false };
  let acc;
  try {
    acc = await chain.call('pos_getValidatorAccounting');
  } catch (e) {
    if (e.notSupported) return unsupported(e);
    throw e;
  }
  const stakers = (await chain.call('pos_getStakerInfo', [now.head])) || [];
  const stakingEpoch = new Map(stakers.map((s) => [lc(s.address), Number(s.stakingEpoch)]));
  // evicted validators leave the staker list but keep their status: also read the known ones
  const addrs = [...new Set([...stakers.map((s) => lc(s.address)), ...(state.get('accAddrs') || [])])];
  const res = await chain.client.batch(addrs.map((a) => ['pos_getValidatorStatus', [a]]));
  const statuses = new Map();
  res.forEach((r, i) => {
    if (r.error) throw new Error(`pos_getValidatorStatus: ${r.error.message}`);
    if (r.result) statuses.set(addrs[i], r.result);
  });

  const out = { active: true, supported: true, accounting: acc, validators: stakers.length, jailed: [], evicted: [], risky: [], expiring: [] };
  for (const [a, s] of statuses) {
    if (s.Evicted) {
      out.evicted.push({ address: a, epoch: s.EvictedEpoch, until: s.EvictedUntilEpoch, cooldown: s.EvictedUntilEpoch > now.epoch, count: s.EvictionCount });
    } else if (s.JailUntilEpoch) {
      out.jailed.push({ address: a, until: s.JailUntilEpoch, points: s.CumulativeJailEpochs, jailCount: s.JailCount });
    }
  }
  out.jailed.sort((x, y) => x.until - y.until);
  out.evicted.sort((x, y) => y.epoch - x.epoch);

  // prediction: "if the current epoch ended now"
  const warmup = !acc || !acc.Initialized || (acc.FirstAccountedEpoch && now.epoch < acc.FirstAccountedEpoch);
  out.warmup = warmup;
  if (cfg.accountability.predict && !warmup) {
    let elSeats = new Map();
    let rpSeats = new Map();
    try {
      // blocks of E are produced by the slot leaders EL(E-1) elected; RP duty of E is RP(E)
      elSeats = count(await chain.call('pos_getEpochLeadersAddrByEpochID', [now.epoch - 1]));
      rpSeats = count(await chain.call('pos_getRandomProposersAddrByEpochID', [now.epoch]));
    } catch (_) { /* no seats: prediction only from the ring */ }
    for (const [a, s] of statuses) {
      if (s.Evicted || !Array.isArray(s.Ring)) continue;
      const copy = JSON.parse(JSON.stringify(s));
      copy.Ring[now.epoch % copy.Ring.length] = {
        Epoch: now.epoch,
        ExpectedBlocksScaled: R.expectedBlocksForSeats(elSeats.get(a) || 0, acc.TotalBlocks || 0),
        ActualBlocks: s.CurrentBlocks,
        ExpectedRPScaled: (rpSeats.get(a) || 0) * R.SCALE,
        ActualRP: s.CurrentRP,
      };
      const eligible = stakingEpoch.has(a) && stakingEpoch.get(a) <= now.epoch;
      const d = R.decide(copy, now.epoch + 1, p, eligible);
      if (d.action === R.JAIL || d.action === R.EVICT) {
        out.risky.push({ address: a, action: d.action, rule: d.rule, duration: d.action === R.JAIL ? R.jailDuration(s, p) : 0 });
      } else if (d.action === R.UNJAIL) {
        out.expiring.push({ address: a, action: d.action, rule: d.rule });
      }
    }
  }
  out.knownAddrs = addrs;
  return out;
}

module.exports = { collectEvents, collectSnapshot, boundaryEvents, toEvent };
