'use strict';
/**
 * STOLASO web UI server (chat, project/file manager, editor, zip export).
 * Security model: loopback bind by default, secret token on every /api call, Host + Origin checks
 * (DNS-rebinding / CSRF), strict CSP, validated paths, body size limit, one job at a time.
 * Anyone holding the token can make this machine execute generated code (inside the sandbox level
 * reported by /api/status) - keep the token private and do not expose the port to untrusted networks.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createEngine } = require('./engine');
const { doctor } = require('./doctor');
const { capabilities } = require('./sandbox');
const platform = require('./platform');

const UI_DIR = path.join(__dirname, '..', 'ui');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/lib.js': ['lib.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml']
};
const SEC_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'x-frame-options': 'DENY'
};

function loadToken(cfg) {
  if (process.env.STOLASO_TOKEN && process.env.STOLASO_TOKEN.length >= 16) return process.env.STOLASO_TOKEN;
  const f = path.join(cfg.dataDir, 'ui-token');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (t.length >= 24) return t; } catch (_) {}
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const t = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(f, t, { mode: 0o600 });
  return t;
}
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const tokenOk = (given, token) => !!given && crypto.timingSafeEqual(sha(given), sha(token));

function hostAllowed(req, extra) {
  const h = String(req.headers.host || '').toLowerCase();
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  return ['localhost', '127.0.0.1', '[::1]', ...extra.map(x => String(x).toLowerCase())].includes(name);
}
function originOk(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch (_) { return false; }
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!size) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

function summarize(r) {
  if (!r) return null;
  return {
    projectId: r.dir ? path.basename(r.dir) : null, task: r.task, language: r.language, status: r.status, label: r.label, ok: r.ok,
    attempts: r.attempts || 0, files: (r.files || []).map(f => f.path),
    errors: (r.errors || []).slice(0, 8).map(e => ({ file: e.file || null, text: String(e.text).slice(0, 1500) })),
    warnings: (r.warnings || []).slice(0, 10), notes: r.notes || [], runOutput: r.runOutput || '', testOutput: r.testOutput || '',
    sandbox: r.sandbox || null, needs: r.needs || null, message: r.message || null
  };
}

function startServer(options = {}) {
  const engine = options.engine || createEngine({ config: options.config });
  const cfg = engine.cfg;
  const token = options.token || loadToken(cfg);
  const store = engine.store;
  const maxBody = cfg.ui.maxBodyMB * 1024 * 1024;
  let busy = null;
  const failures = new Map();

  const send = (res, status, body, headers = {}) => {
    const isBuf = Buffer.isBuffer(body);
    res.writeHead(status, { ...SEC_HEADERS, ...(isBuf ? {} : { 'content-type': 'application/json; charset=utf-8' }), ...headers });
    res.end(isBuf ? body : JSON.stringify(body));
  };

  async function job(res, name, fn) {
    if (busy) return send(res, 409, { error: `Busy: "${busy}" is still running. Only one model job runs at a time.` });
    busy = name;
    res.writeHead(200, { ...SEC_HEADERS, 'content-type': 'application/x-ndjson; charset=utf-8', 'x-accel-buffering': 'no' });
    const emit = o => { try { res.write(JSON.stringify(o) + '\n'); } catch (_) {} };
    engine.progress = m => emit({ type: 'progress', text: String(m) });
    try { emit({ type: 'result', result: summarize(await fn()) }); }
    catch (e) { emit({ type: 'error', message: String(e.message || e).slice(0, 500) }); }
    finally { engine.progress = () => {}; busy = null; res.end(); }
  }

  const execFlags = b => (cfg.ui.allowExecution && cfg.sandbox.mode !== 'off' ? { run: !!b.run, tests: !!b.tests } : { run: false, tests: false });

  async function api(req, res, url) {
    const m = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent); // after "api"
    const q = url.searchParams, method = req.method;
    const body = method === 'GET' || method === 'DELETE' ? {} : await readJson(req, maxBody);

    if (m[0] === 'status' && method === 'GET') {
      const info = await engine.llm.info();
      const cap = await capabilities();
      return send(res, 200, {
        platform: platform.describe(), busy, llm: info,
        modelConfigured: !!(cfg.server.url || cfg.server.modelPath || engine.llm.custom),
        sandbox: { mode: cap.mode, isolatesNetwork: cap.isolatesNetwork, configured: cfg.sandbox.mode },
        executionAllowed: cfg.ui.allowExecution && cfg.sandbox.mode !== 'off', bedrock: engine.bedrockStatus()
      });
    }
    if (m[0] === 'chat' && method === 'POST') {
      const msg = String(body.message || '').trim();
      if (!msg || msg.length > 20000) return send(res, 400, { error: 'message is empty or too long' });
      const ex = execFlags(body);
      return job(res, 'chat', () => body.projectId
        ? engine.improveDir(String(body.projectId), { instruction: msg, ...ex, language: body.language || undefined })
        : engine.handle(msg, { ...ex, language: body.language || undefined }));
    }
    if (m[0] === 'doctor' && method === 'POST') return job(res, 'doctor', async () => {
      const d = await doctor(engine, { probe: body.probe !== false });
      return { status: d.ok ? 'COMPILED' : 'FAILED', label: '', files: [], notes: d.checks.map(c => `${c.level.toUpperCase()} ${c.name}: ${c.detail}`), warnings: [], errors: [], doctor: d };
    });
    if (m[0] === 'bedrock') {
      if (m[1] === 'status') return send(res, 200, { modules: engine.bedrockStatus() });
      if (m[1] === 'search') return send(res, 200, { results: engine.bedrockSearch(String(q.get('q') || ''), 25) });
      if (m[1] === 'class') return send(res, 200, { class: engine.bedrockDescribe(String(q.get('name') || '')) });
      if (m[1] === 'index' && method === 'POST') {
        const dir = path.resolve(String(body.dir || ''));
        if (!body.dir || !fs.existsSync(path.join(dir, 'node_modules', '@minecraft'))) return send(res, 400, { error: 'No node_modules/@minecraft found in that folder' });
        return send(res, 200, { indexed: engine.indexBedrock(dir) });
      }
    }
    if (m[0] === 'projects') {
      if (m.length === 1 && method === 'GET') return send(res, 200, { projects: store.list() });
      if (m.length === 1 && method === 'POST') return send(res, 200, { id: store.create(String(body.title || 'project'), body.language || null) });
      const id = m[1];
      if (m.length === 2 && method === 'DELETE') { store.removeProject(id); return send(res, 200, { ok: true }); }
      if (m[2] === 'tree' && method === 'GET') return send(res, 200, { meta: store.meta(id), files: store.tree(id) });
      if (m[2] === 'file') {
        if (method === 'GET') return send(res, 200, store.read(id, q.get('path') || ''));
        if (method === 'PUT') return send(res, 200, store.write(id, body.path || '', body.content));
        if (method === 'DELETE') { store.remove(id, q.get('path') || ''); return send(res, 200, { ok: true }); }
      }
      if (m[2] === 'rename' && method === 'POST') return send(res, 200, store.rename(id, body.from || '', body.to || ''));
      if (m[2] === 'zip' && method === 'GET') {
        const z = store.exportZip(id);
        return send(res, 200, z.data, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${z.filename.replace(/[^\w.-]/g, '_')}"` });
      }
      if (m[2] === 'verify' && method === 'POST') { const ex = execFlags(body); return job(res, 'verify', () => engine.verifyDir(id, ex)); }
      if (m[2] === 'improve' && method === 'POST') { const ex = execFlags(body); return job(res, 'improve', () => engine.improveDir(id, { instruction: String(body.instruction || ''), errorText: String(body.errorText || ''), ...ex })); }
    }
    return send(res, 404, { error: 'Unknown endpoint' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req, cfg.ui.allowedHosts)) return send(res, 403, { error: 'Host not allowed' });
      const url = new URL(req.url, 'http://local');
      if (!url.pathname.startsWith('/api/')) {
        const ent = STATIC[url.pathname];
        if (!ent || req.method !== 'GET') return send(res, 404, { error: 'Not found' });
        return send(res, 200, fs.readFileSync(path.join(UI_DIR, ent[0])), { 'content-type': ent[1] });
      }
      if (req.method !== 'GET' && !originOk(req)) return send(res, 403, { error: 'Cross-origin request refused' });
      const ip = req.socket.remoteAddress || '?';
      const f = failures.get(ip);
      if (f && f.n >= 10 && Date.now() - f.t < 60000) return send(res, 429, { error: 'Too many failed attempts' });
      if (!tokenOk(req.headers['x-stolaso-token'], token)) {
        failures.set(ip, { n: (f && Date.now() - f.t < 60000 ? f.n : 0) + 1, t: Date.now() });
        return send(res, 401, { error: 'Missing or wrong token' });
      }
      await api(req, res, url);
    } catch (e) {
      if (res.headersSent) return res.end();
      const msg = String(e.message || e);
      const status = e.status || (/not found/i.test(msg) ? 404 : /busy/i.test(msg) ? 409 : 400);
      send(res, status >= 400 && status < 600 ? status : 400, { error: msg.slice(0, 300) });
    }
  });

  return {
    server, engine, token,
    listen(port = cfg.ui.port, host = cfg.ui.host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() { server.close(); engine.close(); }
  };
}

if (require.main === module) {
  const s = startServer();
  s.listen().then(addr => {
    const host = s.engine.cfg.ui.host;
    console.log(`STOLASO UI: http://${host === '0.0.0.0' ? 'localhost' : host}:${addr.port}/#token=${s.token}`);
    console.log('Open that link once; the token is then remembered by the browser. Keep it private.');
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) console.log(`WARNING: listening on ${host} over plain HTTP. Anyone on that network who learns the token can run code on this machine.`);
  }).catch(e => { console.error('Cannot start UI server:', e.message); process.exit(1); });
}

module.exports = { startServer, summarize };
