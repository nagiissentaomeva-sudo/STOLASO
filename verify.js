'use strict';
/**
 * Honest verification. A result gets exactly the status that the evidence supports:
 *   FAILED < UNVERIFIED < SYNTAX_OK < COMPILED < RAN < TESTED
 * "RAN"/"TESTED" are only reported when the code was really executed here and exited cleanly.
 */
const fs = require('fs');
const path = require('path');
const { run, pickBin, truncate, rmrf } = require('./util');
const { guardJs } = require('./apiguard');
const bedrock = require('./bedrock');

const RANK = { FAILED: 0, UNVERIFIED: 1, SYNTAX_OK: 2, COMPILED: 3, RAN: 4, TESTED: 5 };
const BUILD = '.stolaso-build';
const isTestFile = p => /(^|\/)(test_[^/]*\.py|[^/]*_test\.py|[^/]*\.test\.[cm]?js)$/.test(p);
const extOf = p => path.extname(p).slice(1).toLowerCase();

function hasModulePkg(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).type === 'module'; } catch (_) { return false; }
}
function isEsm(content) {
  return /^\s*import\s+(?:[\w*{][^;]*?\s+from\s+)?['"]/m.test(content) || /^\s*export\s+(?:default|const|let|var|function|class|async|\{|\*)/m.test(content);
}
const relErr = (text, full, rel) => String(text).split(full).join(rel);

/* ---------- per-language checks ---------- */

async function checkPython(c, f) {
  const py = await pickBin(['python3', 'python']);
  c.py = py;
  if (!py) { c.unverified(f.path, 'python not found (Termux: pkg install python)'); return; }
  const r = await run(py, ['-B', path.join(__dirname, 'py_guard.py'), path.join(c.dir, f.path)], { cwd: c.dir, timeoutMs: 30000 });
  let out = null; try { out = JSON.parse(r.stdout); } catch (_) {}
  if (!out) { c.unverified(f.path, 'python guard crashed: ' + truncate(r.stderr, 300)); return; }
  if (out.syntax) { c.err(f.path, `SyntaxError: ${out.syntax}`); c.add(`syntax ${f.path}`, false, out.syntax); }
  else c.add(`syntax ${f.path}`, true);
  out.issues.forEach(i => c.err(f.path, i));
  c.add(`api-guard ${f.path}`, out.issues.length === 0, out.issues.join('; '));
  c.level(f.path, 'SYNTAX_OK');
}

async function checkJs(c, f) {
  const full = path.join(c.dir, f.path);
  let target = full;
  if (isEsm(f.content) && !hasModulePkg(c.dir) && !f.path.endsWith('.mjs')) {
    target = path.join(c.buildDir, `esm-${Buffer.from(f.path).toString('hex').slice(0, 24)}.mjs`);
    fs.writeFileSync(target, f.content);
  }
  const r = await run(process.execPath, ['--check', target], { cwd: c.dir, timeoutMs: 30000 });
  if (r.code !== 0) {
    const msg = relErr(r.stderr, target, f.path);
    c.err(f.path, 'SyntaxError: ' + truncate(msg.split('\n').filter(l => l.trim() && !/^Node\.js v/.test(l)).slice(0, 8).join('\n'), 600));
    c.add(`syntax ${f.path}`, false, msg);
    c.level(f.path, 'SYNTAX_OK');
    return;
  }
  c.add(`syntax ${f.path}`, true);
  const issues = guardJs(f.content);
  issues.forEach(i => c.err(f.path, i));
  c.add(`api-guard ${f.path}`, issues.length === 0, issues.join('; '));
  if (c.bedrock) {
    const v = bedrock.validateScript(f.content, f.path, c.bedrock.idxMap);
    v.errors.forEach(e => c.err(f.path, e));
    v.warnings.forEach(w => c.res.warnings.push(`${f.path}: ${w}`));
    c.add(`bedrock-api ${f.path}`, v.errors.length === 0, v.errors.join('; '));
  }
  c.level(f.path, 'SYNTAX_OK');
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const OPTIONAL_CLOSE = new Set(['li', 'p', 'td', 'th', 'tr', 'thead', 'tbody', 'tfoot', 'option', 'dt', 'dd', 'head', 'body', 'html', 'colgroup', 'optgroup']);

async function checkHtml(c, f) {
  const src = f.content.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' '));
  const lineOf = i => src.slice(0, i).split('\n').length;
  const issues = [], stack = [], scripts = [], styles = [];
  const re = /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let m;
  while ((m = re.exec(src))) {
    const close = m[1] === '/', tag = m[2].toLowerCase(), attrs = m[3] || '', line = lineOf(m.index);
    if (!close && (tag === 'script' || tag === 'style')) {
      const low = src.toLowerCase();
      const end = low.indexOf('</' + tag, re.lastIndex);
      if (end < 0) { issues.push(`line ${line}: <${tag}> is never closed`); break; }
      (tag === 'script' ? scripts : styles).push({ attrs, inner: src.slice(re.lastIndex, end), line });
      re.lastIndex = src.indexOf('>', end) + 1;
      checkRefs(attrs, line);
      continue;
    }
    if (!close) checkRefs(attrs, line);
    if (VOID.has(tag) || /\/\s*$/.test(attrs)) continue;
    if (!close) { stack.push({ tag, line }); continue; }
    const at = stack.map(s => s.tag).lastIndexOf(tag);
    if (at < 0) { issues.push(`line ${line}: closing </${tag}> has no matching opening tag`); continue; }
    for (const skipped of stack.splice(at + 1)) if (!OPTIONAL_CLOSE.has(skipped.tag)) issues.push(`line ${skipped.line}: <${skipped.tag}> is not closed`);
    stack.pop();
  }
  for (const s of stack) if (!OPTIONAL_CLOSE.has(s.tag)) issues.push(`line ${s.line}: <${s.tag}> is not closed`);
  if (/<html[\s>]/i.test(src) && !/<!doctype\s+html/i.test(src)) issues.push('missing <!DOCTYPE html>');

  function checkRefs(attrs, line) {
    const rm = attrs.match(/\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!rm) return;
    const ref = (rm[1] || rm[2] || '').split(/[?#]/)[0];
    if (!ref || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(ref)) return;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(f.path), ref));
    if (!c.files.some(x => x.path === target) && !fs.existsSync(path.join(c.dir, target)))
      issues.push(`line ${line}: referenced file '${ref}' does not exist in the project`);
  }

  let n = 0;
  for (const s of scripts) {
    const type = (s.attrs.match(/\btype\s*=\s*["']?([\w/+-]+)/i) || [])[1] || '';
    if (/\bsrc\s*=/.test(s.attrs) || !s.inner.trim()) continue;
    if (type && !/^(module|text\/javascript|application\/javascript)$/i.test(type)) continue;
    const tmp = path.join(c.buildDir, `inline-${++n}.${type === 'module' ? 'mjs' : 'js'}`);
    fs.writeFileSync(tmp, s.inner);
    const r = await run(process.execPath, ['--check', tmp], { timeoutMs: 20000 });
    if (r.code !== 0) issues.push(`inline <script> at line ${s.line}: ` + truncate(relErr(r.stderr, tmp, 'script').split('\n').filter(l => l.trim()).slice(0, 4).join(' | '), 300));
  }
  for (const s of styles) cssIssues(s.inner).forEach(i => issues.push(`inline <style> at line ${s.line}: ${i}`));

  issues.forEach(i => c.err(f.path, i));
  c.add(`html-structure ${f.path}`, issues.length === 0, issues.join('; '));
  c.res.notes.add('HTML/CSS were validated structurally only; they were NOT rendered in a browser.');
  c.level(f.path, 'SYNTAX_OK');
}

function cssIssues(text) {
  const out = [];
  const lineAt = i => text.slice(0, i).split('\n').length;
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));
  if (/\/\*/.test(clean)) out.push('unterminated comment');
  let depth = 0, seg = '', segStart = 0, quote = null, paren = 0;
  const stackKind = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quote) { seg += ch; if (ch === quote && clean[i - 1] !== '\\') quote = null; if (ch === '\n') { out.push(`line ${lineAt(i)}: unterminated string`); quote = null; } continue; }
    if (ch === '"' || ch === "'") { quote = ch; seg += ch; continue; }
    if (ch === '(') paren++; else if (ch === ')') paren--;
    if (paren > 0) { seg += ch; continue; }
    if (ch === '{') {
      if (!seg.trim()) out.push(`line ${lineAt(i)}: block without selector`);
      stackKind.push(/^\s*@(media|supports|layer|container|document|keyframes|font-feature-values)/i.test(seg) ? 'container' : 'rule');
      depth++; seg = ''; segStart = i + 1; continue;
    }
    if (ch === '}') {
      if (seg.trim()) declCheck(seg, segStart);
      depth--; stackKind.pop(); seg = ''; segStart = i + 1;
      if (depth < 0) { out.push(`line ${lineAt(i)}: unexpected '}'`); depth = 0; }
      continue;
    }
    if (ch === ';') { if (seg.trim()) declCheck(seg, segStart); seg = ''; segStart = i + 1; continue; }
    seg += ch;
  }
  if (depth > 0) out.push(`${depth} unclosed '{'`);
  if (paren !== 0) out.push('unbalanced parentheses');
  if (quote) out.push('unterminated string');
  function declCheck(s, at) {
    const t = s.trim();
    const kind = stackKind[stackKind.length - 1];
    const line = lineAt(at + (s.length - s.trimStart().length));
    if (depth === 0) { if (!t.startsWith('@')) out.push(`line ${line}: stray text outside a rule: '${truncate(t, 40)}'`); return; }
    if (kind === 'container') { out.push(`line ${line}: declaration directly inside an at-rule: '${truncate(t, 40)}'`); return; }
    if (t.startsWith('@') || t.startsWith('&')) return;
    if (!/^(?:--[\w-]+|[-\w]+)\s*:/.test(t)) out.push(`line ${line}: invalid declaration '${truncate(t, 50)}'`);
  }
  return out.slice(0, 10);
}
function checkCss(c, f) {
  const issues = cssIssues(f.content);
  issues.forEach(i => c.err(f.path, i));
  c.add(`css-structure ${f.path}`, issues.length === 0, issues.join('; '));
  c.res.notes.add('HTML/CSS were validated structurally only; they were NOT rendered in a browser.');
  c.level(f.path, 'SYNTAX_OK');
}
function checkJson(c, f) {
  try { JSON.parse(f.content); c.add(`json ${f.path}`, true); } catch (e) { c.err(f.path, `invalid JSON: ${e.message}`); c.add(`json ${f.path}`, false, e.message); }
}

async function checkCpp(c, list) {
  const cxx = await pickBin(['g++', 'clang++', 'c++']);
  if (!cxx) { list.forEach(f => c.unverified(f.path, 'no C++ compiler (Termux: pkg install clang)')); return; }
  const srcs = list.filter(f => /\.(cpp|cc|cxx)$/.test(f.path));
  if (!srcs.length) {
    for (const h of list) {
      const r = await run(cxx, ['-std=c++17', '-fsyntax-only', '-x', 'c++', '-I', '.', h.path], { cwd: c.dir, timeoutMs: 120000 });
      if (r.code !== 0) c.err(h.path, truncate(r.stderr, 2000));
      c.add(`c++ syntax ${h.path}`, r.code === 0, r.stderr);
      c.level(h.path, 'COMPILED');
    }
    return;
  }
  const out = path.join(BUILD, 'app');
  const r = await run(cxx, ['-std=c++17', '-Wall', '-Wextra', '-I', '.', ...srcs.map(s => s.path), '-o', out], { cwd: c.dir, timeoutMs: 300000 });
  if (r.code !== 0) {
    const errLines = r.stderr.split('\n').filter(l => /error/i.test(l));
    if (errLines.length && errLines.every(l => /undefined (?:reference to [`'"]?main|symbol: main)/.test(l))) {
      c.res.notes.add('C++ sources compile but there is no main(): treated as a library.');
      list.forEach(f => c.level(f.path, 'COMPILED'));
      c.add('c++ compile', true, 'no main()');
      return;
    }
    const first = errLines[0] || '';
    const blame = list.find(f => first.includes(path.basename(f.path)));
    c.err(blame ? blame.path : null, truncate(r.stderr, 2500));
    c.add('c++ compile', false, r.stderr);
    list.forEach(f => c.level(f.path, 'COMPILED'));
    return;
  }
  if (/warning:/.test(r.stderr)) c.res.warnings.push('C++ compiler warnings: ' + truncate(r.stderr, 500));
  c.add('c++ compile+link', true);
  c.built.cpp = out;
  list.forEach(f => c.level(f.path, 'COMPILED'));
}

async function checkJava(c, list) {
  const javac = await pickBin(['javac']);
  if (!javac) { list.forEach(f => c.unverified(f.path, 'no JDK (Termux: pkg install openjdk-17)')); return; }
  const classes = path.join(BUILD, 'classes');
  fs.mkdirSync(path.join(c.dir, classes), { recursive: true });
  const r = await run(javac, ['-d', classes, ...list.map(f => f.path)], { cwd: c.dir, timeoutMs: 300000 });
  if (r.code !== 0) {
    const blame = list.find(f => r.stderr.includes(path.basename(f.path)));
    c.err(blame ? blame.path : null, truncate(r.stderr, 2500));
  }
  c.add('javac', r.code === 0, r.stderr);
  list.forEach(f => c.level(f.path, 'COMPILED'));
  if (r.code === 0) {
    const mainFile = list.find(f => /public\s+static\s+void\s+main\s*\(/.test(f.content));
    if (mainFile) {
      const pkg = (mainFile.content.match(/^\s*package\s+([\w.]+)\s*;/m) || [])[1];
      c.built.java = (pkg ? pkg + '.' : '') + path.basename(mainFile.path, '.java');
    }
  }
}

async function checkCsharp(c, list) {
  const dotnet = await pickBin(['dotnet']);
  if (dotnet) {
    const csproj = path.join(c.dir, 'StolasoCheck.csproj');
    c.cleanup.push(csproj, path.join(c.dir, 'obj'), path.join(c.dir, 'bin'));
    const build = async type => {
      fs.writeFileSync(csproj, `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>${type}</OutputType><TargetFramework>${c.cfg.csharp.targetFramework}</TargetFramework><Nullable>disable</Nullable><ImplicitUsings>disable</ImplicitUsings></PropertyGroup></Project>`);
      return run(dotnet, ['build', 'StolasoCheck.csproj', '-nologo', '-v:q', '-o', path.join(BUILD, 'out')], { cwd: c.dir, timeoutMs: 600000 });
    };
    let r = await build('Exe');
    let text = r.stdout + r.stderr;
    if (r.code !== 0 && /CS5001/.test(text) && !/error CS(?!5001)/.test(text)) { r = await build('Library'); text = r.stdout + r.stderr; c.res.notes.add('C# has no entry point: built as a library.'); }
    if (r.code !== 0) {
      const lines = [...new Set(text.split('\n').filter(l => /error CS\d+/.test(l)).map(l => l.replace(/\s*\[.*csproj\]\s*$/, '').trim()))];
      const blame = list.find(f => lines[0] && lines[0].includes(path.basename(f.path)));
      c.err(blame ? blame.path : null, truncate(lines.join('\n') || text, 2500));
    } else c.built.cs = path.join(BUILD, 'out', 'StolasoCheck.dll');
    c.add('dotnet build', r.code === 0, text);
    list.forEach(f => c.level(f.path, 'COMPILED'));
    return;
  }
  const mcs = await pickBin(['mcs']);
  if (mcs) {
    const r = await run(mcs, ['-out:' + path.join(BUILD, 'app.exe'), ...list.map(f => f.path)], { cwd: c.dir, timeoutMs: 300000 });
    if (r.code !== 0) c.err(null, truncate(r.stdout + r.stderr, 2500));
    else if (await pickBin(['mono'])) c.built.mono = path.join(BUILD, 'app.exe');
    c.add('mcs', r.code === 0, r.stdout + r.stderr);
    list.forEach(f => c.level(f.path, 'COMPILED'));
    return;
  }
  list.forEach(f => c.unverified(f.path, 'no C# compiler found (dotnet or mcs). The code was NOT compiled'));
}

/* ---------- run / test phase ---------- */

async function runTests(c, timeoutMs) {
  const testFiles = c.files.filter(f => isTestFile(f.path));
  if (!testFiles.length) return null;
  const isPy = testFiles.some(f => f.path.endsWith('.py'));
  const [cmd, args] = isPy ? [c.py || await pickBin(['python3', 'python']), ['-B', '-m', 'unittest', 'discover', '-s', '.', '-p', 'test_*.py']] : [process.execPath, ['--test']];
  if (!cmd) return null;
  const r = await run(cmd, args, { cwd: c.dir, timeoutMs, input: '' });
  return { ok: r.code === 0 && !r.timedOut, out: truncate((r.stdout + '\n' + r.stderr).trim(), 3000), timedOut: r.timedOut };
}

function pickRun(c) {
  const code = c.files.filter(f => !isTestFile(f.path));
  const byBase = (list, names) => list.find(f => names.includes(path.basename(f.path))) || list[0];
  const py = code.filter(f => extOf(f.path) === 'py');
  if (py.length && c.py) {
    const e = py.find(f => path.basename(f.path) === 'main.py') || py.find(f => /__main__/.test(f.content)) || py[0];
    return { cmd: c.py, args: ['-B', e.path], label: e.path };
  }
  const js = code.filter(f => /\.(js|mjs|cjs)$/.test(f.path));
  if (js.length) { const e = byBase(js, ['main.js', 'index.js', 'app.js', 'server.js']); return { cmd: process.execPath, args: [e.path], label: e.path }; }
  if (c.built.cpp) return { cmd: path.join(c.dir, c.built.cpp), args: [], label: 'C++ binary' };
  if (c.built.java) return { cmd: 'java', args: ['-cp', path.join(BUILD, 'classes'), c.built.java], label: c.built.java };
  if (c.built.cs) return { cmd: 'dotnet', args: [c.built.cs], label: 'C# app' };
  if (c.built.mono) return { cmd: 'mono', args: [c.built.mono], label: 'C# app' };
  return null;
}

/* ---------- entry ---------- */

async function verify({ dir, files, cfg, run: doRun, tests: doTests, idxMap, bedrockMode }) {
  const buildDir = path.join(dir, BUILD);
  fs.mkdirSync(buildDir, { recursive: true });
  const res = { checks: [], errors: [], warnings: [], notes: new Set(), levels: {}, runOutput: '', testOutput: '' };
  const c = {
    dir, files, cfg, res, buildDir, built: {}, cleanup: [], py: null,
    bedrock: bedrockMode ? { idxMap: idxMap || {} } : null,
    add: (name, ok, msg) => res.checks.push({ name, ok, msg: msg ? truncate(msg, 500) : '' }),
    err: (file, text) => res.errors.push({ file, text: truncate(text, 2500) }),
    level: (f, l) => { res.levels[f] = l; },
    unverified: (f, why) => { res.levels[f] = 'UNVERIFIED'; res.warnings.push(`${f}: could not be verified - ${why}`); res.checks.push({ name: `tool ${f}`, ok: false, msg: why }); }
  };
  try {
    for (const f of files) {
      const e = extOf(f.path);
      if (e === 'py') await checkPython(c, f);
      else if (['js', 'mjs', 'cjs'].includes(e)) await checkJs(c, f);
      else if (['html', 'htm'].includes(e)) await checkHtml(c, f);
      else if (e === 'css') checkCss(c, f);
      else if (e === 'json') checkJson(c, f);
    }
    const cpp = files.filter(f => /\.(cpp|cc|cxx|h|hpp)$/.test(f.path));
    const java = files.filter(f => f.path.endsWith('.java'));
    const cs = files.filter(f => f.path.endsWith('.cs'));
    if (cpp.length) await checkCpp(c, cpp);
    if (java.length) await checkJava(c, java);
    if (cs.length) await checkCsharp(c, cs);
    if (bedrockMode) validateBedrockExtras(c);

    let status;
    const ranks = Object.values(res.levels).map(l => RANK[l]);
    if (res.errors.length) status = 'FAILED';
    else if (!ranks.length) status = 'UNVERIFIED';
    else status = Object.keys(RANK).find(k => RANK[k] === Math.min(...ranks));

    if (bedrockMode) {
      res.notes.add('Bedrock scripts cannot run outside Minecraft: only syntax + API-reference checks were done. Test in-game.');
    } else if (status === 'SYNTAX_OK' || status === 'COMPILED') {
      const timeoutMs = cfg.run.timeoutMs;
      if (doTests) {
        const t = await runTests(c, timeoutMs);
        if (!t) res.notes.add('Automatic tests are not available for this language/project.');
        else {
          res.testOutput = t.out;
          if (t.ok) status = 'TESTED';
          else { c.err(null, `Tests failed:\n${t.out}`); status = 'FAILED'; }
        }
      }
      if (doRun && status !== 'TESTED' && status !== 'FAILED') {
        const p = pickRun(c);
        if (!p) res.notes.add('Nothing runnable was found to execute.');
        else {
          const r = await run(p.cmd, p.args, { cwd: dir, timeoutMs, input: cfg.run.stdin || '' });
          res.runOutput = truncate((r.stdout + (r.stderr ? '\n[stderr]\n' + r.stderr : '')).trim(), 2000);
          if (r.timedOut) { res.notes.add(`${p.label} did not exit within ${timeoutMs} ms (it may be a long-running program); it was stopped. Not counted as a successful run.`); }
          else if (r.code !== 0) { c.err(null, `Running ${p.label} exited with code ${r.code}:\n${truncate(r.stderr || r.stdout, 1800)}`); status = 'FAILED'; }
          else status = 'RAN';
        }
      }
    }
    if (res.errors.length) status = 'FAILED';
    res.status = status;
  } finally {
    rmrf(buildDir);
    rmrf(path.join(dir, '__pycache__'));
    c.cleanup.forEach(rmrf);
  }
  res.notes = [...res.notes];
  return res;
}

function validateBedrockExtras(c) {
  validateManifestInto(c);
}
function validateManifestInto(c) {
  const errs = bedrock.validateManifest(c.files);
  errs.forEach(e => c.err('manifest.json', e));
  c.add('bedrock manifest', errs.length === 0, errs.join('; '));
  if (!c.files.some(f => f.path === 'manifest.json')) return;
  c.level('manifest.json', 'SYNTAX_OK');
}

module.exports = { verify, RANK, isTestFile, cssIssues, BUILD };
