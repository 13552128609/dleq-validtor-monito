'use strict';

/*
 * Chain helpers over one RPC client: epoch / slot info, block headers, the first block of an epoch
 * and the last block of an epoch. Epoch and slot of a block are encoded in its difficulty
 * (epoch = d >> 32, slot = (d & 0xffffffff) >> 8).
 */

const hex = (n) => `0x${n.toString(16)}`;
const epochOfHeader = (h) => Number(BigInt(h.difficulty) >> 32n);
const slotOfHeader = (h) => Number((BigInt(h.difficulty) & 0xffffffffn) >> 8n);

class Chain {
  constructor(client) {
    this.client = client;
    this.hdrCache = new Map();
    this.info = null;
  }

  call(m, p = []) {
    return this.client.call(m, p);
  }

  // Static chain parameters (cached).
  async params() {
    if (!this.info) {
      const [chainId, slotCount, slotTime] = await Promise.all([
        this.call('eth_chainId'), this.call('pos_getSlotCount'), this.call('pos_getSlotTime'),
      ]);
      this.info = { chainId: Number(chainId), slotCount: Number(slotCount), slotTime: Number(slotTime) };
      this.info.epochSeconds = this.info.slotCount * this.info.slotTime;
    }
    return this.info;
  }

  async now() {
    const [epoch, slot, head] = await Promise.all([this.call('pos_getEpochID'), this.call('pos_getSlotID'), this.call('eth_blockNumber')]);
    return { epoch: Number(epoch), slot: Number(slot), head: Number(head) };
  }

  async hdr(n) {
    if (this.hdrCache.has(n)) return this.hdrCache.get(n);
    const h = await this.call('eth_getBlockByNumber', [hex(n), false]);
    if (!h) throw new Error(`block ${n} not found`);
    const v = { number: n, hash: h.hash, parentHash: h.parentHash, timestamp: Number(h.timestamp), epoch: epochOfHeader(h), slot: slotOfHeader(h), miner: h.miner };
    if (this.hdrCache.size > 5000) this.hdrCache.clear();
    this.hdrCache.set(n, v);
    return v;
  }

  // First block number whose epoch >= e (head + 1 when none). Interpolation from the head keeps
  // this to a few dozen header reads on a long chain.
  async firstBlockOfEpoch(e, head) {
    const { slotCount } = await this.params();
    const top = await this.hdr(head);
    if (top.epoch < e) return head + 1;
    // at most one block per slot: the answer is >= head - (slots between e's start and the head)
    const slotsBack = (top.epoch - e) * slotCount + top.slot;
    let lo = Math.max(0, head - slotsBack - 1);
    let hi = head;
    // widen lo until its epoch < e (it is, unless the chain had a long stop)
    while (lo > 0 && (await this.hdr(lo)).epoch >= e) lo = Math.max(0, lo - slotCount);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await this.hdr(mid)).epoch >= e) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  // Last block of epoch e (null when e has no block or is not finished).
  async lastBlockOfEpoch(e, head) {
    const next = await this.firstBlockOfEpoch(e + 1, head);
    if (next > head) return null; // e + 1 has not started: e is not finished
    const last = next - 1;
    if (last < 0 || (await this.hdr(last)).epoch !== e) return null;
    return last;
  }
}

module.exports = { Chain, hex, epochOfHeader, slotOfHeader };
