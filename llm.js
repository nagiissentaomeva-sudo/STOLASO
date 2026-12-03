'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/**
 * LLM adapter.
 *  - default: talks to a local llama.cpp `llama-server` (OpenAI-compatible HTTP API) that loads YOUR GGUF.
 *    If no server is running it starts one from server.modelPath (no model download, no cloud).
 *  - custom: pass `llm: async (messages, opts) => string | {text, truncated}` to reuse a model that is
 *    already loaded inside your existing Node project (e.g. node-llama-cpp).
 */
class LLM {
  constructor(cfg, custom) {
    this.cfg = cfg;
    this.custom = custom || null;
    this.proc = null;
    this.ready = false;
    this.base = cfg.server.url || `http://${cfg.server.host}:${cfg.server.port}`;
    LLM.instances.add(this);
  }

  async _alive() {
    for (const p of ['/health', '/v1/models']) {
      try {
        const r = await fetch(this.base + p, { signal: AbortSignal.timeout(2500) });
        if (r.ok) return true;
        if (r.status !== 404) return false;
      } catch (_) { return false; }
    }
    return false;
  }

  async ensureReady() {
    if (this.custom || this.ready) return;
    if (await this._alive()) { this.ready = true; return; }
    const s = this.cfg.server;
    if (s.url) throw new Error(`Cannot reach llama-server at ${s.url}`);
    if (!s.autoStart) throw new Error(`llama-server is not running on ${this.base} and autoStart is off`);
    if (!s.modelPath || !fs.existsSync(s.modelPath))
      throw new Error('Model not found. Set STOLASO_MODEL=/path/to/qwen-coder.gguf (or server.modelPath in stolaso.config.json).');

    fs.mkdirSync(this.cfg.dataDir, { recursive: true });
    const logPath = path.join(this.cfg.dataDir, 'llama-server.log');
    const fd = fs.openSync(logPath, 'a');
    const args = ['-m', s.modelPath, '-c', String(s.ctx), '-t', String(s.threads), '--host', s.host, '--port', String(s.port), ...(s.extraArgs || [])];
    let spawnError = null, exited = false;
    this.proc = spawn(s.binary, args, { stdio: ['ignore', fd, fd] });
    this.proc.on('error', e => { spawnError = e; });
    this.proc.on('exit', () => { exited = true; });

    const deadline = Date.now() + s.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(spawnError.code === 'ENOENT'
        ? `'${s.binary}' not found. Termux: pkg install llama-cpp (or set STOLASO_LLAMA_BIN).`
        : `Cannot start llama-server: ${spawnError.message}`);
      if (exited) throw new Error(`llama-server exited. See ${logPath}`);
      if (await this._alive()) { this.ready = true; return; }
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error(`llama-server did not become ready in time. See ${logPath}`);
  }

  async chat(messages, opts = {}) {
    const g = Object.assign({}, this.cfg.generation, opts);
    if (this.custom) {
      const r = await this.custom(messages, g);
      return typeof r === 'string' ? { text: r, truncated: false } : { text: r.text || '', truncated: !!r.truncated };
    }
    await this.ensureReady();
    const stream = typeof g.onToken === 'function';
    const body = { messages, temperature: g.temperature, top_p: g.topP, max_tokens: g.maxTokens, stream, cache_prompt: true };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), g.timeoutMs);
    try {
      const res = await fetch(this.base + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      if (!stream) {
        const d = await res.json();
        const c = d.choices && d.choices[0];
        if (!c) throw new Error('LLM returned no choices');
        return { text: (c.message && c.message.content) || '', truncated: c.finish_reason === 'length' };
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '', text = '', finish = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const p = line.slice(5).trim();
          if (p === '[DONE]') continue;
          try {
            const ch = JSON.parse(p).choices[0];
            const d = ch.delta && ch.delta.content;
            if (d) { text += d; g.onToken(d); }
            if (ch.finish_reason) finish = ch.finish_reason;
          } catch (_) { /* partial json line */ }
        }
      }
      return { text, truncated: finish === 'length' };
    } finally { clearTimeout(timer); }
  }

  close() {
    if (this.proc && !this.proc.killed) { try { this.proc.kill('SIGTERM'); } catch (_) {} }
    this.proc = null; this.ready = false;
  }
}

LLM.instances = new Set();
process.on('exit', () => LLM.instances.forEach(l => l.close()));

module.exports = { LLM };
