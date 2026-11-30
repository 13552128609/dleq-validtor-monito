'use strict';

/*
 * Chain quality (go-wanchain core/blockchain_wan.go ChainQuality):
 *   CQ at flat slot F = blocks whose slot lies in [F - 2K, F) x 1000 / 2K   (per mille)
 *   K = SlotCount / 12, flat slot = epoch x SlotCount + slot.
 * Computed from block headers (lib blockindex), so it is right for any past slot.
 */

const { blockIndex } = require('../blockindex');

const LEVELS = ['ok', 'low', 'critical', 'belowMin'];
const LEVEL_TEXT = { ok: '正常', low: '偏低', critical: '危险', belowMin: '低于最低值' };

function levelOf(cq, th) {
  if (cq >= th.nonCritical) return 'ok';
  if (cq >= th.critical) return 'low';
  if (cq >= th.min) return 'critical';
  return 'belowMin';
}

// true when level a is at least as bad as level b
const atOrBelow = (a, b) => LEVELS.indexOf(a) >= LEVELS.indexOf(b);

/*
 * windowSlots: the report window (e.g. 24h = 17280 slots at 5s); sampled every sampleSlots, at most
 * 48 points so a long window stays a few hundred header reads.
 * Returns { now, min, avg, samples, blocks, slots, fill, level, minLevel, api }.
 * With windowSlots = 0 only the current value is computed (cheap, used by the alert tick).
 */
async function collect(client, cfg, { windowSlots = 0 } = {}) {
  const th = cfg.chainQuality.thresholds;
  const SC = Number(await client.call('pos_getSlotCount'));
  const W = 2 * (SC / 12);
  const epoch = Number(await client.call('pos_getEpochID'));
  const slot = Number(await client.call('pos_getSlotID'));
  const Fnow = epoch * SC + slot;
  const bi = await blockIndex(client);
  const cqAt = async (F) => {
    const blocks = (await bi.idx(F)) - (await bi.idx(Math.max(0, F - W)));
    return Math.floor((blocks * 1000) / W);
  };

  const step = Math.max(1, cfg.chainQuality.sampleSlots || 720, Math.ceil(windowSlots / 48));
  const points = [Fnow];
  for (let F = Fnow - step; windowSlots && F >= Fnow - windowSlots; F -= step) points.push(F);
  await bi.prefetch(points.flatMap((F) => [F, F - W]).concat(windowSlots ? [Fnow - windowSlots] : []));

  const samples = [];
  for (const F of points) samples.push({ flat: F, cq: await cqAt(F) });
  const now = samples[0].cq;
  const min = Math.min(...samples.map((s) => s.cq));
  const avg = Math.round(samples.reduce((s, x) => s + x.cq, 0) / samples.length);
  let blocks = null;
  let fill = null;
  if (windowSlots) {
    blocks = (await bi.idx(Fnow)) - (await bi.idx(Fnow - windowSlots));
    fill = blocks / windowSlots;
  }
  let api = null;
  try {
    api = Number(await client.call('pos_getChainQuality', [epoch, slot]));
  } catch (_) { /* informative only */ }

  return {
    epoch, slot, window: W, now, min, avg, samples: samples.length, blocks, slots: windowSlots, fill, api,
    level: levelOf(now, th), minLevel: levelOf(min, th),
  };
}

module.exports = { collect, levelOf, atOrBelow, LEVELS, LEVEL_TEXT };
