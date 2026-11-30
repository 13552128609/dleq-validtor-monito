'use strict';

const net = require('net');

// An error answered by the node (as opposed to a transport failure): retrying another endpoint
// does not help, and "method not found" means the node does not have the API.
function rpcError(method, err) {
  const e = new Error(`${method}: ${err.message}`);
  e.rpc = true;
  e.code = err.code;
  e.notSupported = err.code === -32601 || /does not exist|not available|method not found/i.test(err.message || '');
  return e;
}

// Dependency-free JSON-RPC client over the gwan IPC socket.
class IpcClient {
  constructor(socketPath, { timeoutMs = 60000 } = {}) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.socket = null;
  }

  connect() {
    if (this.socket) return Promise.resolve(this);
    // concurrent calls share one connection attempt
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      sock.setEncoding('utf8');
      sock.once('connect', () => {
        this.socket = sock;
        resolve(this);
      });
      sock.once('error', (err) => {
        if (!this.socket) reject(new Error(`IPC connect ${this.socketPath}: ${err.message}`));
      });
      sock.on('data', (chunk) => this._onData(chunk));
      sock.on('close', () => {
        for (const { reject: rj, timer } of this.pending.values()) {
          clearTimeout(timer);
          rj(new Error('IPC socket closed'));
        }
        this.pending.clear();
        this.socket = null;
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  _onData(chunk) {
    this.buffer += chunk;
    // gwan writes one JSON object per line; fall back to brace counting if not.
    let idx;
    while ((idx = this._frameEnd()) >= 0) {
      const raw = this.buffer.slice(0, idx + 1);
      this.buffer = this.buffer.slice(idx + 1).replace(/^\s+/, '');
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (e) {
        continue;
      }
      for (const m of Array.isArray(msg) ? msg : [msg]) {
        const p = this.pending.get(m.id);
        if (!p) continue;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (p.batch) p.resolve(m); // batch items settle with the raw { result | error }
        else if (m.error) p.reject(rpcError(p.method, m.error));
        else p.resolve(m.result);
      }
    }
  }

  _frameEnd() {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = 0; i < this.buffer.length; i++) {
      const c = this.buffer[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  async call(method, params = []) {
    await this.connect();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: timeout after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  // JSON-RPC batch: calls = [[method, params], ...] -> [{ result } | { error }, ...] in the same order
  async batch(calls) {
    if (!calls.length) return [];
    await this.connect();
    const reqs = calls.map(([method, params]) => ({ jsonrpc: '2.0', id: this.nextId++, method, params: params || [] }));
    const out = reqs.map((r) => new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(r.id);
        resolve({ error: { message: `${r.method}: timeout after ${this.timeoutMs}ms` } });
      }, this.timeoutMs);
      this.pending.set(r.id, { resolve, reject: resolve, timer, method: r.method, batch: true });
    }));
    this.socket.write(JSON.stringify(reqs) + '\n');
    return Promise.all(out);
  }

  close() {
    if (this.socket) this.socket.destroy();
    this.socket = null;
  }
}

// Same interface as IpcClient over HTTP(S) JSON-RPC (public mainnet / testnet nodes).
class HttpClient {
  constructor(url, { timeoutMs = 60000 } = {}) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
  }

  async call(method, params = []) {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status} from ${this.url}`);
    const msg = await res.json();
    if (msg.error) throw rpcError(method, msg.error);
    return msg.result;
  }

  async batch(calls) {
    if (!calls.length) return [];
    const reqs = calls.map(([method, params]) => ({ jsonrpc: '2.0', id: this.nextId++, method, params: params || [] }));
    // public nodes drop a connection now and then under load: retry the whole batch (reads only)
    let msg;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(this.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqs),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`batch of ${reqs.length}: HTTP ${res.status} from ${this.url}`);
        msg = await res.json();
        break;
      } catch (e) {
        if (attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 1000 * attempt * attempt));
      }
    }
    const byId = new Map((Array.isArray(msg) ? msg : [msg]).map((m) => [m.id, m]));
    return reqs.map((r) => byId.get(r.id) || { error: { message: `${r.method}: no response in batch` } });
  }

  close() {}
}

// http(s)://... -> HttpClient, anything else is an IPC socket path.
function rpcClient(target, opts) {
  return /^https?:\/\//.test(target) ? new HttpClient(target, opts) : new IpcClient(target, opts);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/*
 * Client over a list of endpoints: a transport failure (timeout, connection refused, HTTP 5xx)
 * retries the call on the next endpoint, an error answered by the node is thrown at once.
 * `stats` counts consecutive failed calls so the monitor can report an RPC outage.
 */
class FailoverClient {
  constructor(targets, { timeoutMs = 30000, retries = 2 } = {}) {
    this.targets = targets;
    this.clients = targets.map((t) => rpcClient(t, { timeoutMs }));
    this.active = 0;
    this.retries = retries;
    this.stats = { consecutiveFailures: 0, lastError: null };
  }

  get target() {
    return this.targets[this.active];
  }

  async _run(fn) {
    let lastErr;
    const attempts = this.clients.length * (this.retries + 1);
    for (let i = 0; i < attempts; i++) {
      const c = this.clients[this.active];
      try {
        const r = await fn(c);
        this.stats.consecutiveFailures = 0;
        return r;
      } catch (e) {
        if (e.rpc) {
          this.stats.consecutiveFailures = 0;
          throw e;
        }
        lastErr = e;
        if (c.close) c.close();
        this.active = (this.active + 1) % this.clients.length;
        await sleep(Math.min(5000, 500 * (i + 1)));
      }
    }
    this.stats.consecutiveFailures++;
    this.stats.lastError = lastErr && lastErr.message;
    throw lastErr;
  }

  call(method, params = []) {
    return this._run((c) => c.call(method, params));
  }

  batch(calls) {
    return this._run((c) => c.batch(calls));
  }

  close() {
    for (const c of this.clients) if (c.close) c.close();
  }
}

module.exports = { IpcClient, HttpClient, FailoverClient, rpcClient, rpcError, sleep };
