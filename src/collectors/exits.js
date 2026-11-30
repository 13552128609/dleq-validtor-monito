'use strict';

/*
 * Voluntary exits on the staking precompile 0x...da (core/vm/pos_staking_contracts.go):
 *
 *   validatorExit  stakeUpdate(addr, 0): NextLockEpochs = 0, the validator leaves at StakingEpoch + LockEpochs
 *   delegateOut    delegateOut(validator): the delegator's QuitEpoch = now + 3 (QuitDelay)
 *   partnerExit    partnerIn(addr, renewal = false): no renewal, the partner leaves at its StakingEpoch + LockEpochs
 *                  (there is no partnerOut method)
 *
 * Logs are scanned with eth_getLogs from the saved cursor to the head (Apollo-era event layout:
 * topics = [sig, sender, posAddress, lockEpoch | value], partnerIn data = renewal).
 * The staker list at the head gives the effective epoch and amounts, and the pending-exit lists.
 * A validator that disappears from the staker list between two ticks is reported as gone.
 */

const { Interface, formatEther, getAddress } = require('ethers');
const { hex } = require('../chain');

const STAKING = '0x00000000000000000000000000000000000000da';
const IFACE = new Interface([
  'event stakeUpdate(address indexed sender, address indexed posAddress, uint indexed lockEpoch)',
  'event delegateOut(address indexed sender, address indexed posAddress)',
  'event partnerIn(address indexed sender, address indexed posAddress, uint indexed value, bool renewal)',
]);
const TOPICS = ['stakeUpdate', 'delegateOut', 'partnerIn'].map((n) => IFACE.getEvent(n).topicHash);

const lc = (a) => a.toLowerCase();
const wan = (hexWei) => {
  if (hexWei === undefined || hexWei === null) return null;
  const v = Number(formatEther(BigInt(hexWei)));
  return v >= 100 ? Math.round(v) : Math.round(v * 100) / 100;
};

function indexStakers(list) {
  const m = new Map();
  for (const s of list || []) {
    m.set(lc(s.address), {
      address: lc(s.address),
      amount: wan(s.amount),
      stakingEpoch: Number(s.stakingEpoch),
      lockEpochs: Number(s.lockEpochs),
      nextLockEpochs: Number(s.nextLockEpochs),
      clients: new Map((s.clients || []).map((c) => [lc(c.address), { amount: wan(c.amount), quitEpoch: Number(c.quitEpoch || 0) }])),
      partners: new Map((s.partners || []).map((p) => [lc(p.address), {
        amount: wan(p.amount), renewal: !!p.renewal, stakingEpoch: Number(p.stakingEpoch), lockEpochs: Number(p.lockEpochs),
      }])),
    });
  }
  return m;
}

function decodeLog(l) {
  let parsed;
  try {
    parsed = IFACE.parseLog(l);
  } catch (_) {
    return null;
  }
  if (!parsed) return null;
  const sender = lc(getAddress(parsed.args.sender));
  const validator = lc(getAddress(parsed.args.posAddress));
  const base = { txHash: l.transactionHash, block: Number(l.blockNumber), logIndex: Number(l.logIndex), sender, validator };
  if (parsed.name === 'stakeUpdate') {
    if (Number(parsed.args.lockEpoch) !== 0) return null; // a lock change, not an exit
    return { ...base, kind: 'validatorExit' };
  }
  if (parsed.name === 'delegateOut') return { ...base, kind: 'delegateOut' };
  if (parsed.name === 'partnerIn') {
    if (parsed.args.renewal) return null;
    return { ...base, kind: 'partnerExit', value: wan(parsed.args.value) };
  }
  return null;
}

async function scanLogs(chain, from, to, maxScan) {
  const logs = [];
  for (let a = from; a <= to; a += maxScan) {
    const b = Math.min(to, a + maxScan - 1);
    const part = await chain.call('eth_getLogs', [{ address: STAKING, fromBlock: hex(a), toBlock: hex(b), topics: [TOPICS] }]);
    logs.push(...(part || []));
  }
  return logs;
}

/*
 * Returns { events, scannedTo, stakers (snapshot for the state), pending (for the report) }.
 */
async function collect(chain, cfg, state, now) {
  const { exits: X } = cfg;
  const last = state.get('exitsBlock');
  const from = last === null || last === undefined ? Math.max(0, now.head - X.initialLookbackBlocks) : last + 1;
  const list = await chain.call('pos_getStakerInfo', [now.head]);
  const stakers = indexStakers(list);
  const events = [];

  if (from <= now.head) {
    const logs = await scanLogs(chain, from, now.head, X.maxScanBlocks || 5000);
    for (const l of logs) {
      const d = decodeLog(l);
      if (!d) continue;
      const s = stakers.get(d.validator);
      const ev = { key: `exit:${d.txHash}:${d.logIndex}`, type: 'exit', ...d };
      if (d.kind === 'validatorExit') {
        ev.amount = s ? s.amount : null;
        ev.exitEpoch = s ? s.stakingEpoch + s.lockEpochs : null;
      } else if (d.kind === 'delegateOut') {
        const c = s && s.clients.get(d.sender);
        ev.amount = c ? c.amount : null;
        // QuitEpoch = epoch of the delegateOut tx + QuitDelay (3)
        ev.exitEpoch = c && c.quitEpoch ? c.quitEpoch : (await chain.hdr(d.block)).epoch + 3;
      } else if (d.kind === 'partnerExit') {
        const p = s && s.partners.get(d.sender);
        ev.amount = p ? p.amount : d.value;
        ev.exitEpoch = p ? p.stakingEpoch + p.lockEpochs : null;
      }
      events.push(ev);
    }
  }

  // validators that left the staker list since the last tick
  const prev = state.get('stakers');
  if (prev && Array.isArray(prev.addresses)) {
    for (const a of prev.addresses) {
      if (!stakers.has(a)) events.push({ key: `gone:${a}:${now.epoch}`, type: 'exit', kind: 'validatorGone', validator: a, epoch: now.epoch });
    }
  }

  // pending exits (report)
  const pending = { validators: [], delegators: [], partners: [] };
  for (const s of stakers.values()) {
    // LockEpochs 0 = genesis staker, never leaves (epoch_leader_selection.go)
    if (s.nextLockEpochs === 0 && s.lockEpochs > 0) pending.validators.push({ validator: s.address, amount: s.amount, exitEpoch: s.stakingEpoch + s.lockEpochs });
    for (const [a, c] of s.clients) if (c.quitEpoch) pending.delegators.push({ delegator: a, validator: s.address, amount: c.amount, exitEpoch: c.quitEpoch });
    for (const [a, p] of s.partners) if (!p.renewal) pending.partners.push({ partner: a, validator: s.address, amount: p.amount, exitEpoch: p.stakingEpoch + p.lockEpochs });
  }
  for (const k of Object.keys(pending)) pending[k].sort((x, y) => x.exitEpoch - y.exitEpoch);

  return { events, scannedTo: now.head, snapshot: { addresses: [...stakers.keys()] }, pending, validatorCount: stakers.size };
}

module.exports = { collect, decodeLog, TOPICS, STAKING };
