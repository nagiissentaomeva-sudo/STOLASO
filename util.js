'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function deepMerge(t, s) {
  for (const k of Object.keys(s || {})) {
    const v = s[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (!t[k] || typeof t[k] !== 'object') t[k] = {};
      deepMerge(t[k], v);
    } else t[k] = v;
  }
  return t;
}

/** Resolve a relative path inside root; refuses anything that could escape it. */
function safeJoin(root, rel) {
  const clean = String(rel).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (!clean || clean.split('/').some(p => p === '..' || p === '')) throw new Error(`Unsafe path: ${rel}`);
  if (/[\0<>:"|?*]/.test(clean)) throw new Error(`Invalid characters in path: ${rel}`);
  const rootAbs = path.resolve(root);
  const full = path.resolve(rootAbs, clean);
  if (!full.startsWith(rootAbs + path.sep)) throw new Error(`Path escapes workspace: ${rel}`);
  return full;
}

function normPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}

function writeFiles(root, files) {
  fs.mkdirSync(root, { recursive: true });
  for (const f of files) {
    const full = safeJoin(root, f.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, f.content, 'utf8');
  }
}

function slug(s) {
  return String(s).toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'task';
}

function truncate(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s;
}

function run(cmd, args = [], opts = {}) {
  return new Promise(resolve => {
    const child = execFile(cmd, args, {
      cwd: opts.cwd, timeout: opts.timeoutMs || 60000, killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: opts.env || process.env
    }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false, missing: false });
      resolve({
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: stdout || '', stderr: stderr || '',
        timedOut: !!(err.killed && err.signal === 'SIGKILL'),
        missing: err.code === 'ENOENT'
      });
    });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(opts.input || ''); }
  });
}

const haveCache = new Map();
async function have(cmd) {
  if (!haveCache.has(cmd)) {
    const r = await run(cmd, ['--version'], { timeoutMs: 20000 });
    haveCache.set(cmd, !r.missing);
  }
  return haveCache.get(cmd);
}
async function pickBin(list) {
  for (const c of list) if (await have(c)) return c;
  return null;
}

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {} }

module.exports = { deepMerge, safeJoin, normPath, writeFiles, slug, truncate, run, have, pickBin, rmrf };
