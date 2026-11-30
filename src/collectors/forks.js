'use strict';

/*
 * Fork entry detection for DleqV2 and validator accountability.
 *
 * The first block whose epoch >= the fork epoch is the fork block (pluto.go logs "Entered DleqV2 fork" /
 * "Entered validator accountability fork" there). Each entry is announced once (state.forks).
 * Before a fork the report shows a countdown; after DleqV2 it shows the random-beacon counts of the
 * previous epoch (pos_getValidRBCnt: valid dkg1 / dkg2 / sig txs), the DleqV2 health signal.
 * Accountability: the first accounted epoch is A+3, settled at the A+4 boundary.
 */

const FORKS = [
  { id: 'dleqV2', key: 'dleqV2Epoch', name: 'DleqV2' },
  { id: 'accountability', key: 'accountabilityEpoch', name: '问责(accountability)' },
];

async function collect(chain, cfg, state, now) {
  const { epochSeconds } = await chain.params();
  const out = { forks: [], events: [] };
  for (const f of FORKS) {
    const forkEpoch = cfg.forks && cfg.forks[f.key];
    if (!forkEpoch) continue;
    const info = { id: f.id, name: f.name, epoch: forkEpoch, active: now.epoch >= forkEpoch };
    if (!info.active) {
      info.epochsLeft = forkEpoch - now.epoch;
      info.eta = forkEpoch * epochSeconds; // epoch E starts at unix E x epochSeconds
      info.secondsLeft = info.eta - Math.floor(Date.now() / 1000);
    } else {
      let entry = (state.get('forks') || {})[f.id];
      if (!entry) {
        const n = await chain.firstBlockOfEpoch(forkEpoch, now.head);
        const h = await chain.hdr(n);
        const parent = n > 0 ? await chain.hdr(n - 1) : null;
        entry = {
          epoch: forkEpoch, block: n, hash: h.hash, time: h.timestamp,
          parentEpoch: parent ? parent.epoch : null,
          late: now.epoch > forkEpoch + 1, // the monitor started well after the fork
        };
        out.events.push({ key: `fork:${f.id}:${forkEpoch}`, type: 'fork', fork: f.id, name: f.name, ...entry });
      }
      info.entry = entry;
      if (f.id === 'accountability') {
        info.firstAccountedEpoch = forkEpoch + 3;
        info.firstSettleEpoch = forkEpoch + 4;
      }
    }
    out.forks.push(info);
  }

  // DleqV2 health: valid RB tx counts of the previous epoch
  const dleq = out.forks.find((f) => f.id === 'dleqV2');
  if (dleq && dleq.active && now.epoch - 1 >= dleq.epoch) {
    try {
      const [dkg1, dkg2, sig] = (await chain.call('pos_getValidRBCnt', [now.epoch - 1])).map(Number);
      dleq.rb = { epoch: now.epoch - 1, dkg1, dkg2, sig };
    } catch (e) {
      dleq.rb = { epoch: now.epoch - 1, error: e.message };
    }
  }
  return out;
}

// Mark announced fork entries in the state (after the alert was sent).
function commit(state, events) {
  const forks = { ...(state.get('forks') || {}) };
  for (const e of events) {
    if (e.type !== 'fork') continue;
    forks[e.fork] = { epoch: e.epoch, block: e.block, hash: e.hash, time: e.time, parentEpoch: e.parentEpoch, late: e.late };
  }
  state.set('forks', forks);
}

module.exports = { collect, commit, FORKS };
