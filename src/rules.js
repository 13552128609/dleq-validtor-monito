'use strict';

/*
 * JS port of go-wanchain pos/epochLeader/validator_accountability.go: decideValidatorActionRule,
 * detectOffenseRule (incl. the fast idle rule), decayJailPoints, offenseReachesEvictPoints and the
 * jail duration. Rule names match the Go offenseRule* constants. Parameters come from the network
 * config (posconfig Mainnet/TestnetAccountabilityParams). Used to predict the next boundary only;
 * the chain decides.
 */

const SCALE = 1_000_000; // vm.ValidatorRatioScale
const RING_SIZE = 14; // vm.ValidatorEpochRingSize
const RANDOM_PROPER_COUNT = 25; // posconfig.RandomProperCount
const EPOCH_LEADER_COUNT = 50; // posconfig.EpochLeaderCount

const NONE = 'none';
const JAIL = 'jail';
const UNJAIL = 'unjail';
const EVICT = 'evict';

const RULE_TEXT = {
  idle: '长期空闲(无出块/无RP)',
  fastIdle: '单 epoch 完全空闲',
  fastBlocks: '短窗口出块率过低',
  blocks: '出块率过低',
  rpMissAll: '未提交任何 RP',
  rpSevere: 'RP 缺失严重',
  pointsAtExpiry: '刑满时积分达到驱逐线',
};

const rpThreshold = (p, base) => {
  if (!p.RPSampleSeats) return base;
  const s = Math.floor((base * RANDOM_PROPER_COUNT) / p.RPSampleSeats);
  return s === 0 ? 1 : s;
};

function windowSums(st, evalEpoch, w) {
  const s = { count: 0, expRP: 0, actRP: 0, expBlocks: 0, actBlocks: 0 };
  if (evalEpoch <= w) return s;
  const start = evalEpoch - w;
  for (const r of st.Ring) {
    if (r.Epoch < start || r.Epoch >= evalEpoch) continue;
    s.count++;
    s.expRP += r.ExpectedRPScaled;
    s.actRP += r.ActualRP;
    s.expBlocks += r.ExpectedBlocksScaled;
    s.actBlocks += r.ActualBlocks;
  }
  return s;
}

// actual / (expectedScaled/SCALE) <= bps/10000
const ratioAtMost = (actual, expectedScaled, bps) =>
  expectedScaled !== 0 && BigInt(actual) * BigInt(SCALE) * 10000n <= BigInt(expectedScaled) * BigInt(bps);

function decay(st, evalEpoch, p) {
  if (st.Evicted || st.JailUntilEpoch !== 0) return;
  if (st.LastDecayEpoch === 0) {
    st.LastDecayEpoch = evalEpoch;
    return;
  }
  while (evalEpoch >= st.LastDecayEpoch + p.DecayEpochs) {
    st.CumulativeJailEpochs = Math.max(0, st.CumulativeJailEpochs - p.DecayAmount);
    st.LastDecayEpoch += p.DecayEpochs;
    if (st.CumulativeJailEpochs === 0) {
      st.LastDecayEpoch = evalEpoch;
      return;
    }
  }
}

function offenseReachesEvict(st, p) {
  if (!p.EvictPoints) return false;
  if (p.JailPointsPerOffense >= p.EvictPoints) return true;
  return st.CumulativeJailEpochs >= p.EvictPoints - p.JailPointsPerOffense;
}

function idleFastOffense(st, evalEpoch, p) {
  if (!p.IdleFastMinExpected || !evalEpoch) return false;
  const e = evalEpoch - 1;
  if (st.LastActiveEpoch >= e) return false;
  const r = st.Ring[e % st.Ring.length];
  return !!r && r.Epoch === e && r.ActualBlocks === 0 && r.ExpectedBlocksScaled >= p.IdleFastMinExpected * SCALE;
}

function detectOffense(st, evalEpoch, p) {
  if (evalEpoch > st.LastActiveEpoch && evalEpoch - st.LastActiveEpoch > p.IdleEpochs) {
    const w = windowSums(st, evalEpoch, p.IdleEpochs);
    if (w.expRP >= rpThreshold(p, p.IdleExpectedRPMin) * SCALE) {
      return { action: st.IdleJailCount + 1 >= p.IdleEvictJailCount ? EVICT : JAIL, rule: 'idle' };
    }
  }
  if (idleFastOffense(st, evalEpoch, p)) {
    return { action: st.IdleJailCount + 1 >= p.IdleEvictJailCount ? EVICT : JAIL, rule: 'fastIdle' };
  }
  const fast = windowSums(st, evalEpoch, p.FastWindow);
  if (fast.count === p.FastWindow &&
    fast.expRP >= rpThreshold(p, p.IdleExpectedRPMin) * SCALE &&
    fast.expBlocks >= p.FastBlockMinExpected * SCALE &&
    ratioAtMost(fast.actBlocks, fast.expBlocks, p.FastBlockRatioBps)) {
    return { action: JAIL, rule: 'fastBlocks' };
  }
  const semi = windowSums(st, evalEpoch, p.SemiWindow);
  if (semi.count === p.SemiWindow) {
    if (semi.expRP >= rpThreshold(p, p.BlockMinExpectedRP) * SCALE &&
      semi.expBlocks >= p.BlockMinExpected * SCALE &&
      ratioAtMost(semi.actBlocks, semi.expBlocks, p.JailRatioBps)) {
      return { action: JAIL, rule: 'blocks' };
    }
    if (semi.expRP >= rpThreshold(p, p.RPMissAllMinExpected) * SCALE && semi.actRP === 0) {
      return { action: JAIL, rule: 'rpMissAll' };
    }
    if (semi.expRP >= rpThreshold(p, p.RPSevereMinExpected) * SCALE && ratioAtMost(semi.actRP, semi.expRP, p.RPSevereRatioBps)) {
      return { action: JAIL, rule: 'rpSevere' };
    }
  }
  return { action: NONE, rule: '' };
}

// decideValidatorActionRule (eligible) / decideJailExpiry (not eligible). Mutates st like the Go code.
function decide(st, evalEpoch, p, eligible = true) {
  if (st.Evicted) return { action: NONE, rule: '' };
  if (st.JailUntilEpoch > 0) {
    if (evalEpoch < st.JailUntilEpoch) return { action: NONE, rule: '' };
    if (st.CumulativeJailEpochs >= p.EvictPoints) return { action: EVICT, rule: 'pointsAtExpiry' };
    return { action: UNJAIL, rule: '' };
  }
  decay(st, evalEpoch, p);
  if (!eligible) return { action: NONE, rule: '' };
  st.JailReason = 0;
  const r = detectOffense(st, evalEpoch, p);
  if (r.action === JAIL && offenseReachesEvict(st, p)) return { action: EVICT, rule: r.rule };
  return r;
}

// Sentence of the next jail (status before jailValidator increments JailCount).
function jailDuration(st, p) {
  let d = p.JailBaseEpochs;
  for (let n = 1; n < st.JailCount + 1 && d < p.JailMaxEpochs; n++) d *= 2;
  return Math.min(d, p.JailMaxEpochs);
}

// Expected scaled blocks for EL seats: totalBlocks * seats / EpochLeaderCount, scaled.
const expectedBlocksForSeats = (seats, totalBlocks) =>
  seats ? Number((BigInt(totalBlocks) * BigInt(seats) * BigInt(SCALE)) / BigInt(EPOCH_LEADER_COUNT)) : 0;

module.exports = {
  SCALE, RING_SIZE, NONE, JAIL, UNJAIL, EVICT, RULE_TEXT,
  windowSums, decide, detectOffense, offenseReachesEvict, jailDuration, expectedBlocksForSeats,
};
