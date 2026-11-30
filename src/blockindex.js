'use strict';

/*
 * Slot -> block lookup on a Wanchain PoS chain.  Every block header carries its epoch / slot in the
 * difficulty (epoch = d >> 32, slot = (d & 0xffffffff) >> 8) and blocks have strictly increasing
 * slots (at most one per slot), so the blocks whose flat slot (epoch x SlotCount + slot) lies in
 * [a, b) are the block numbers [idx(a), idx(b)), idx(x) = first block with flat slot >= x.
 * idx() is an interpolation + bisection search with cached header reads.
 */

async function blockIndex(c) {
  const SC = Number(await c.call('pos_getSlotCount'));
  const head = Number(await c.call('eth_blockNumber'));
  let firstPos = 1;
  try {
    firstPos = Math.max(1, Number((await c.call('pos_getPosInfo')).firstBlockNumber || 0));
  } catch (_) { /* pluto: PoS from block 1 */ }
  const stats = { reads: 0 };
  // ---- flat slot of a block, cached ----
  const cache = new Map();
  async function flatOf(n) {
    if (cache.has(n)) return cache.get(n);
    stats.reads++;
    const h = await c.call('eth_getBlockByNumber', [`0x${n.toString(16)}`, false]);
    const d = BigInt(h.difficulty);
    const f = Number(d >> 32n) * SC + Number((d & 0xffffffffn) >> 8n);
    cache.set(n, f);
    return f;
  }
  const headFlat = await flatOf(head);

  // first block number whose flat slot >= x (head + 1 when none); blocks have strictly increasing
  // slots, so the blocks in [a, b) are idx(b) - idx(a). Interpolation search inside [lo, hi].
  const known = []; // sorted [x, idx] results, used to narrow later searches
  const memo = new Map();
  const idx = (x) => {
    if (!memo.has(x)) memo.set(x, search(x));
    return memo.get(x);
  };
  // run the searches of many points 6 at a time (public RPC: each header read is a round trip)
  async function prefetch(xs) {
    const todo = [...new Set(xs)].filter((x) => !memo.has(x));
    const next = async () => { while (todo.length) await idx(todo.shift()); };
    await Promise.all(Array.from({ length: 6 }, next));
  }
  async function search(x) {
    // at most one block per slot, so the blocks in [x, headFlat] are <= headFlat - x + 1
    let lo = Math.max(firstPos, head - headFlat + x);
    let hi = head + 1; // answer in [lo, hi]
    for (const [kx, ki] of known) {
      if (kx <= x) lo = Math.max(lo, ki);
      if (kx >= x) hi = Math.min(hi, ki);
    }
    if (x > headFlat) lo = hi = head + 1;
    while (lo < hi) {
      const fLo = await flatOf(lo);
      if (fLo >= x) { hi = lo; break; }
      // interpolate between lo and the known upper end (head when hi is past it)
      const top = Math.min(hi, head);
      const fTop = await flatOf(top);
      let mid;
      if (fTop < x) { lo = top + 1; break; }
      mid = lo + Math.floor(((x - fLo) * (top - lo)) / Math.max(1, fTop - fLo));
      mid = Math.min(Math.max(mid, lo + 1), top);
      const width = hi - lo;
      if ((await flatOf(mid)) >= x) hi = mid;
      else lo = mid + 1;
      if (hi - lo > width / 2 && lo < hi) { // interpolation stalled: one bisection step
        const m = Math.floor((lo + hi) / 2);
        if ((await flatOf(m)) >= x) hi = m;
        else lo = m + 1;
      }
    }
    known.push([x, lo]);
    known.sort((a, b) => a[0] - b[0]);
    return lo;
  }
  return { SC, head, headFlat, firstPos, flatOf, idx, prefetch, stats };
}

module.exports = { blockIndex };
