'use strict';

/*
 * Telegram Bot API sender (sendMessage, HTML parse mode).
 * - messages longer than maxMessageChars are split on line boundaries
 * - 429 waits retry_after, transport errors / 5xx retry with backoff
 * - dryRun (or no token / chat id) prints to stdout instead
 */

const { sleep } = require('../rpc');

// TELEGRAM_PROXY set: requests go through undici's ProxyAgent. Not set: direct connection (Node's
// global fetch ignores HTTPS_PROXY, so a system-wide proxy variable has no effect).
function makeFetch(proxy) {
  if (!proxy) return fetch;
  const { fetch: ufetch, ProxyAgent } = require('undici');
  const dispatcher = new ProxyAgent(proxy);
  return (url, opts) => ufetch(url, { ...opts, dispatcher });
}

// proxy URL for logs, without user:password
const proxyText = (p) => (p ? p.replace(/\/\/[^@/]*@/, '//***@') : '');

class Telegram {
  constructor(cfg, { dryRun = false, log = console } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.dryRun = dryRun || !cfg.enabled || !cfg.token || !cfg.chatId;
    this.fetch = makeFetch(cfg.proxy);
    this.route = cfg.proxy ? `proxy ${proxyText(cfg.proxy)}` : 'direct';
    if (!dryRun && cfg.enabled && (!cfg.token || !cfg.chatId)) {
      log.warn('[telegram] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set: messages are printed only');
    }
  }

  static split(text, max) {
    if (text.length <= max) return [text];
    const parts = [];
    let cur = '';
    for (const line of text.split('\n')) {
      const l = line.length > max ? `${line.slice(0, max - 1)}…` : line;
      if (cur.length + l.length + 1 > max) {
        parts.push(cur);
        cur = '';
      }
      cur = cur ? `${cur}\n${l}` : l;
    }
    if (cur) parts.push(cur);
    return parts;
  }

  async send(text) {
    const parts = Telegram.split(text, this.cfg.maxMessageChars || 4000);
    for (const p of parts) await this._sendOne(p);
    if (!this.dryRun) {
      // log the title line (tags and entities stripped) of what was sent
      const title = text.split('\n')[0].replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      const where = `chat ${this.cfg.chatId}${this.cfg.threadId ? ` topic ${this.cfg.threadId}` : ''}`;
      this.log.info(`[telegram] 已发送：${title}（${where}${parts.length > 1 ? `，分 ${parts.length} 条` : ''}）`);
    }
  }

  async _sendOne(text) {
    if (this.dryRun) {
      this.log.info(`[telegram:dry-run]\n${text}\n`);
      return;
    }
    const url = `${this.cfg.apiBase}/bot${this.cfg.token}/sendMessage`;
    const body = JSON.stringify({
      chat_id: this.cfg.chatId,
      ...(this.cfg.threadId ? { message_thread_id: Number(this.cfg.threadId) } : {}),
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: !!this.cfg.disablePreview },
    });
    for (let attempt = 1; ; attempt++) {
      let res;
      let msg;
      try {
        res = await this.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(20000) });
        msg = await res.json().catch(() => ({}));
      } catch (e) {
        if (attempt >= 5) {
          const why = (e.cause && (e.cause.code || e.cause.message)) || '';
          throw new Error(`telegram: ${e.message}${why ? ` (${why})` : ''}${this.cfg.proxy ? ` via proxy ${proxyText(this.cfg.proxy)}` : '; direct, no TELEGRAM_PROXY set'}`);
        }
        await sleep(2000 * attempt);
        continue;
      }
      if (res.ok && msg.ok) return;
      if (res.status === 429 && attempt < 5) {
        await sleep(((msg.parameters && msg.parameters.retry_after) || 5) * 1000);
        continue;
      }
      if (res.status >= 500 && attempt < 5) {
        await sleep(2000 * attempt);
        continue;
      }
      // the token is part of the URL: never echo the URL
      throw new Error(`telegram: HTTP ${res.status} ${msg.description || ''}`.trim());
    }
  }
}

module.exports = { Telegram };
