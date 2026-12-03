'use strict';
/**
 * Diagnostics. The model connection is reported as VERIFIED only if a real llama-server answered a real
 * completion request in this run. Everything else is reported as what it is: missing / unreachable / unverified.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, pickBin } = require('./util');
const { capabilities } = require('./sandbox');
const platform = require('./platform');
const bedrock = require('./bedrock');

function isGguf(file) {
  try { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, 0); fs.closeSync(fd); return b.toString('latin1') === 'GGUF'; } catch (_) { return false; }
}

/** Looks for *.gguf files in the usual places (two levels deep). Returns qwen-looking files first. */
function discoverModels(extraDirs = []) {
  const home = os.homedir();
  const dirs = [process.cwd(), path.join(process.cwd(), 'models'), home, path.join(home, 'models'), path.join(home, 'storage', 'downloads'), path.join(home, 'storage', 'shared', 'Download'), '/sdcard/Download', '/storage/emulated/0/Download', path.join(home, 'Downloads'), ...extraDirs];
  const found = new Map();
  const scan = (d, depth) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isFile() && /\.gguf$/i.test(e.name)) { try { found.set(full, fs.statSync(full).size); } catch (_) {} }
      else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.') && e.name !== 'node_modules') scan(full, depth - 1);
    }
  };
  dirs.forEach(d => scan(d, 2));
  return [...found].map(([file, size]) => ({ file, sizeMB: Math.round(size / 1048576), qwen: /qwen/i.test(file), coder: /coder/i.test(file) }))
    .sort((a, b) => (b.qwen - a.qwen) || (b.coder - a.coder));
}

async function doctor(engine, { probe = true } = {}) {
  const cfg = engine.cfg, checks = [];
  const add = (name, level, detail) => checks.push({ name, level, detail });
  add('Node.js', Number(process.versions.node.split('.')[0]) >= 18 ? 'ok' : 'fail', `v${process.versions.node} on ${platform.describe()}`);

  // --- model file
  const s = cfg.server;
  if (s.url) add('Model source', 'ok', `external llama-server: ${s.url}`);
  else if (!s.modelPath) {
    const found = discoverModels();
    add('Model file', 'fail', 'STOLASO_MODEL / server.modelPath is not set.' + (found.length ? ' Found: ' + found.slice(0, 4).map(f => `${f.file} (${f.sizeMB} MB${f.qwen ? ', qwen' : ''})`).join('; ') : ' No .gguf file found in the usual folders.'));
  } else if (!fs.existsSync(s.modelPath)) add('Model file', 'fail', `not found: ${s.modelPath}`);
  else if (!isGguf(s.modelPath)) add('Model file', 'fail', `exists but is not a GGUF file (bad magic): ${s.modelPath}`);
  else add('Model file', /qwen/i.test(s.modelPath) ? 'ok' : 'warn', `${s.modelPath} (${Math.round(fs.statSync(s.modelPath).size / 1048576)} MB GGUF)` + (/qwen/i.test(s.modelPath) ? '' : ' - name does not say "qwen"; any GGUF chat model will work but quality is untested'));

  // --- llama-server binary
  if (!s.url) {
    const r = await run(s.binary, ['--version'], { timeoutMs: 15000 });
    add('llama-server binary', r.missing ? 'fail' : 'ok', r.missing ? `'${s.binary}' not found (Termux: pkg install llama-cpp; Windows/Linux: llama.cpp release; or set STOLASO_LLAMA_BIN)` : String((r.stdout + r.stderr).split('\n').find(l => /version|build/i.test(l)) || 'found').slice(0, 120));
  }

  // --- live server + real completion
  const info = await engine.llm.info();
  let modelVerified = false;
  if (!info.reachable && !info.custom) {
    add('Server connection', 'warn', `no llama-server answering at ${info.url}. It will be started automatically when a model path is set (autoStart=${s.autoStart}).`);
  } else if (info.reachable) {
    add('Server connection', 'ok', `${info.url} model=${info.model || '?'} n_ctx=${info.n_ctx || '?'}`);
    if (info.n_ctx && info.n_ctx < 4096) add('Context size', 'warn', `n_ctx=${info.n_ctx} is small; multi-file projects need >= 8192`);
    if (probe) {
      const t0 = Date.now();
      try {
        const r = await engine.llm.chat([{ role: 'user', content: 'Reply with exactly one word: OK' }], { maxTokens: 12, temperature: 0, timeoutMs: 120000 });
        modelVerified = !!(r.text && r.text.trim());
        add('Real completion test', modelVerified ? 'ok' : 'fail', modelVerified ? `model answered "${r.text.trim().slice(0, 40)}" in ${Date.now() - t0} ms` : 'server answered with empty text');
      } catch (e) { add('Real completion test', 'fail', e.message); }
    }
  } else add('Model source', 'ok', 'custom llm function supplied by the host application (not verified here)');

  // --- sandbox + toolchains
  const cap = await capabilities();
  add('Sandbox', cap.isolatesNetwork ? 'ok' : 'warn', `level=${cap.mode}` + (cap.isolatesNetwork ? '' : ' - WEAK: copy + env scrub + rlimits + timeout only; no network/filesystem isolation on this system'));
  const tools = { python: await pickBin(platform.pythonCandidates()), 'c++': await pickBin(['g++', 'clang++', 'c++']), java: await pickBin(['javac']), 'c#': await pickBin(['dotnet', 'mcs']) };
  for (const [k, v] of Object.entries(tools)) add(`Toolchain ${k}`, v ? 'ok' : 'warn', v ? v : 'not installed: code in this language will be reported UNVERIFIED');
  const bs = bedrock.status(engine.idxMap);
  add('Bedrock API index', bs.length ? 'ok' : 'warn', bs.length ? bs.map(b => `${b.module}@${b.version} (${b.classes} classes)`).join(', ') : 'empty: run /bedrock-index (add-on code cannot be validated without it)');

  return { checks, modelVerified, ok: !checks.some(c => c.level === 'fail') };
}

function formatDoctor(d) {
  const icon = { ok: '✅', warn: '🟡', fail: '❌' };
  return d.checks.map(c => `${icon[c.level]} ${c.name}: ${c.detail}`).join('\n') +
    `\n\nQwen/GGUF connection: ${d.modelVerified ? 'VERIFIED (real answer received)' : 'NOT VERIFIED'}`;
}

module.exports = { doctor, formatDoctor, discoverModels, isGguf };
