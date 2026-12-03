'use strict';
/**
 * Minecraft Bedrock Script API support.
 * The model is NEVER trusted to remember the API. Instead:
 *   1. the real TypeScript definitions (@minecraft/server etc.) are indexed once from node_modules,
 *   2. a relevant digest of that index is put into the prompt,
 *   3. generated code is validated against the index (imports, world/system chains, forbidden globals).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ---------- d.ts parsing ---------- */

function blankComments(t) {
  return t.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
          .replace(/(^|[^:'"\w])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
}
function matchBrace(s, open) {
  let d = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') d++;
    else if (s[i] === '}' && --d === 0) return i;
  }
  return -1;
}
function splitTop(body, seps) {
  const out = []; let depth = 0, start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if ('({[<'.includes(c)) depth++;
    else if (')}]>'.includes(c)) { if (!(c === '>' && body[i - 1] === '=')) depth--; }
    else if (depth <= 0 && seps.includes(c)) { out.push(body.slice(start, i)); start = i + 1; }
  }
  const tail = body.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}
const MEMBER = /^(?:(?:public|protected)\s+)?(?:static\s+)?(?:readonly\s+)?(?:abstract\s+)?(?:(?:get|set)\s+)?(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*(\?)?\s*([:(<])/;

function simpleType(txt) {
  const m = txt.match(/^\s*([A-Za-z_$][\w$.]*)\s*(\[\]|<)?/);
  if (!m || m[2]) return null;               // arrays / generics: unknown element chain
  return m[1];
}
function parseMember(st) {
  if (!st || /^private\b/.test(st) || /^constructor\b/.test(st)) return null;
  const m = st.match(MEMBER);
  if (!m) return null;
  const name = m[1] || m[2] || m[3];
  if (name === 'constructor') return null;
  const method = m[5] !== ':';
  let type = null;
  if (!method) type = simpleType(st.slice(m[0].length));
  return { name, method, type, sig: st.replace(/\s+/g, ' ').slice(0, 140) };
}

function parseDts(raw) {
  const text = blankComments(raw);
  const classes = {}, exportsSet = new Set(), consts = {};
  const re = /^export\s+(?:declare\s+)?(?:abstract\s+)?(?:const\s+)?(class|interface|enum|const|function|type|namespace)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(text))) {
    const kind = m[1], name = m[2];
    exportsSet.add(name);
    if (kind === 'const') {
      const tm = text.slice(re.lastIndex, re.lastIndex + 160).match(/^\s*:\s*([A-Za-z_$][\w$.]*)/);
      if (tm) consts[name] = tm[1];
      continue;
    }
    if (kind !== 'class' && kind !== 'interface' && kind !== 'enum') continue;
    const open = text.indexOf('{', re.lastIndex);
    if (open < 0) continue;
    const close = matchBrace(text, open);
    if (close < 0) continue;
    const header = text.slice(re.lastIndex, open);
    const body = text.slice(open + 1, close);
    const em = header.match(/\bextends\s+([^{]+)/);
    const ext = em ? em[1].split(',').map(s => (s.trim().match(/^[A-Za-z_$][\w$]*/) || [''])[0]).filter(Boolean) : [];
    const members = {};
    if (kind === 'enum') {
      for (const part of splitTop(body, [','])) {
        const x = part.trim().match(/^(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))/);
        if (x) { const n = x[1] || x[2] || x[3]; members[n] = { name: n, method: false, type: null, sig: part.trim().replace(/\s+/g, ' ').slice(0, 80) }; }
      }
    } else {
      for (const st of splitTop(body, [';'])) { const mem = parseMember(st.trim()); if (mem) members[mem.name] = mem; }
    }
    if (classes[name]) { Object.assign(classes[name].members, members); classes[name].ext.push(...ext); }
    else classes[name] = { kind, ext, members };
    re.lastIndex = close + 1;
  }
  return { classes, exports: [...exportsSet], consts };
}

/* ---------- index store ---------- */

const safe = mod => mod.replace(/[^\w.-]+/g, '_');
function storeDir(cfg) { return path.join(cfg.dataDir, 'bedrock'); }

function saveIndex(cfg, moduleName, version, parsed) {
  fs.mkdirSync(storeDir(cfg), { recursive: true });
  const idx = { module: moduleName, version, ...parsed };
  fs.writeFileSync(path.join(storeDir(cfg), safe(moduleName) + '.json'), JSON.stringify(idx));
  return idx;
}
function loadIndexes(cfg) {
  const map = {};
  const dir = storeDir(cfg);
  if (!fs.existsSync(dir)) return map;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const idx = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      idx.exportSet = new Set(idx.exports);
      map[idx.module] = idx;
    } catch (_) { /* ignore broken index */ }
  }
  return map;
}
/** Index every @minecraft/* package found in <dir>/node_modules (npm install @minecraft/server @minecraft/server-ui). */
function indexFromNodeModules(cfg, dir) {
  const base = path.join(path.resolve(dir), 'node_modules', '@minecraft');
  if (!fs.existsSync(base)) throw new Error(`No node_modules/@minecraft in ${dir}. Run: npm install @minecraft/server @minecraft/server-ui --prefix ${dir}`);
  const done = [];
  for (const name of fs.readdirSync(base)) {
    const pdir = path.join(base, name);
    const pj = path.join(pdir, 'package.json');
    if (!fs.existsSync(pj)) continue;
    const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
    const dts = path.join(pdir, pkg.types || 'index.d.ts');
    if (!fs.existsSync(dts)) continue;
    const parsed = parseDts(fs.readFileSync(dts, 'utf8'));
    const idx = saveIndex(cfg, `@minecraft/${name}`, pkg.version, parsed);
    done.push({ module: idx.module, version: idx.version, classes: Object.keys(parsed.classes).length });
  }
  if (!done.length) throw new Error('No type definitions found.');
  return done;
}
function indexFromFile(cfg, moduleName, dtsPath, version) {
  const parsed = parseDts(fs.readFileSync(dtsPath, 'utf8'));
  const idx = saveIndex(cfg, moduleName, version || 'unknown', parsed);
  return [{ module: idx.module, version: idx.version, classes: Object.keys(parsed.classes).length }];
}

/* ---------- lookup helpers ---------- */

function getMember(idx, cls, name, seen = new Set()) {
  if (!idx || !idx.classes[cls] || seen.has(cls)) return null;
  seen.add(cls);
  const c = idx.classes[cls];
  if (c.members[name]) return c.members[name];
  for (const p of c.ext) { const r = getMember(idx, p, name, seen); if (r) return r; }
  return null;
}
function allMemberNames(idx, cls, seen = new Set(), out = new Set()) {
  if (!idx || !idx.classes[cls] || seen.has(cls)) return out;
  seen.add(cls);
  Object.keys(idx.classes[cls].members).forEach(n => out.add(n));
  idx.classes[cls].ext.forEach(p => allMemberNames(idx, p, seen, out));
  return out;
}
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function suggest(name, candidates) {
  return [...candidates].map(c => [c, lev(name.toLowerCase(), c.toLowerCase())]).sort((x, y) => x[1] - y[1]).slice(0, 3).filter(x => x[1] <= Math.max(4, name.length / 2)).map(x => x[0]);
}

/* ---------- prompt digest ---------- */

const TR_EN = { oyuncu: 'player', blok: 'block', varlık: 'entity', yaratık: 'entity', mob: 'entity', eşya: 'item', envanter: 'inventory container', dünya: 'world', sohbet: 'chat', mesaj: 'message', komut: 'command', can: 'health', sağlık: 'health', efekt: 'effect', patlama: 'explosion', öl: 'die death', doğ: 'spawn', katıl: 'join spawn', ayrıl: 'leave', ışınla: 'teleport', zaman: 'time tick', gece: 'time', skor: 'score scoreboard', etiket: 'tag', hasar: 'damage hurt', konum: 'location', kır: 'break', yerleştir: 'place', menü: 'form ui', form: 'form', ses: 'sound', parçacık: 'particle', hava: 'weather', tuş: 'button', kullan: 'use', ölüm: 'die death', saldır: 'hit damage', boyut: 'dimension' };

function tokens(request) {
  const out = new Set();
  for (const w of String(request).toLowerCase().split(/[^a-zçğıöşü0-9]+/).filter(x => x.length > 2)) {
    out.add(w);
    for (const k of Object.keys(TR_EN)) if (w.startsWith(k)) TR_EN[k].split(' ').forEach(x => out.add(x));
  }
  return [...out];
}
function score(name, toks) {
  const n = name.toLowerCase(); let s = 0;
  for (const t of toks) { if (n === t) s += 3; else if (n.includes(t)) s += 1; }
  return s;
}

function buildDigest(request, idxMap, cfg) {
  const budget = cfg.bedrock.digestChars;
  const toks = tokens(request);
  const parts = [];
  for (const idx of Object.values(idxMap)) {
    const lines = [`# ${idx.module} v${idx.version}`];
    const used = new Set();
    for (const [cname, type] of Object.entries(idx.consts)) {
      const cls = idx.classes[type]; if (!cls) continue;
      used.add(type);
      lines.push(`const ${cname}: ${type} -> members: ${[...allMemberNames(idx, type)].join(', ')}`);
      for (const mem of Object.values(cls.members)) {
        if (!mem.type || !idx.classes[mem.type] || !/Events$/.test(mem.type)) continue;
        used.add(mem.type);
        const names = [...allMemberNames(idx, mem.type)];
        const ranked = names.map(n => [n, score(n, toks)]).sort((a, b) => b[1] - a[1]);
        const picked = ranked.filter(x => x[1] > 0).map(x => x[0]);
        lines.push(`${cname}.${mem.name} events${picked.length ? ' (relevant)' : ''}: ${(picked.length ? picked : names.slice(0, 12)).join(', ')}  [use ${cname}.${mem.name}.<event>.subscribe(cb)]`);
      }
    }
    const ranked = Object.keys(idx.classes).filter(n => !used.has(n))
      .map(n => [n, score(n, toks) * 2 + Object.keys(idx.classes[n].members).reduce((a, k) => a + (score(k, toks) > 0 ? 1 : 0), 0)])
      .filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 10);
    for (const [n] of ranked) {
      const mems = Object.values(idx.classes[n].members);
      const hit = mems.filter(x => score(x.name, toks) > 0).slice(0, 6).map(x => x.sig);
      const rest = mems.filter(x => score(x.name, toks) === 0).slice(0, 10).map(x => x.name);
      lines.push(`${idx.classes[n].kind} ${n}${idx.classes[n].ext.length ? ' extends ' + idx.classes[n].ext.join(',') : ''}: ${hit.concat(rest).join(' | ')}`);
    }
    parts.push(lines.join('\n'));
  }
  let text = parts.join('\n\n');
  if (text.length > budget) text = text.slice(0, budget) + '\n...[digest truncated]';
  return text;
}

/* ---------- validation ---------- */

const FORBIDDEN = [
  [/(?<![\w$.])setTimeout\s*\(/, 'setTimeout is not available in Bedrock scripting; use system.runTimeout(callback, ticks)'],
  [/(?<![\w$.])setInterval\s*\(/, 'setInterval is not available in Bedrock scripting; use system.runInterval(callback, ticks)'],
  [/(?<![\w$.])clearTimeout\s*\(|(?<![\w$.])clearInterval\s*\(/, 'clearTimeout/clearInterval are not available; use system.clearRun(id)'],
  [/(?<![\w$.])require\s*\(/, 'require() is not supported; use ES module imports'],
  [/(?<![\w$.])(?:window|document|localStorage|XMLHttpRequest)\b/, 'browser globals do not exist in Bedrock scripting'],
  [/(?<![\w$.])process\./, 'Node.js process does not exist in Bedrock scripting'],
  [/(?<![\w$.])fetch\s*\(/, 'fetch() does not exist in Bedrock scripting (only @minecraft/server-net has HTTP)']
];

function stripCode(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/^[ \t]*\/\/.*$/gm, m => ' '.repeat(m.length));
}
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function validateScript(code, rel, idxMap) {
  const src = stripCode(code);
  const errors = [], warnings = [];
  const lineOf = i => src.slice(0, i).split('\n').length;
  const imported = new Map(); // local -> {mod, name}
  let m;

  for (const [re, msg] of FORBIDDEN) { const x = re.exec(src); if (x) errors.push(`line ${lineOf(x.index)}: ${msg}`); }

  const reImp = /import\s*([^;]*?)\s*from\s*['"]([^'"]+)['"]/g;
  while ((m = reImp.exec(src))) {
    const clause = m[1], mod = m[2], line = lineOf(m.index);
    if (mod.startsWith('.')) continue;
    if (!mod.startsWith('@minecraft/')) { errors.push(`line ${line}: module '${mod}' cannot be imported in Bedrock scripting (only @minecraft/* and relative files)`); continue; }
    const idx = idxMap[mod];
    const ns = clause.match(/\*\s+as\s+([\w$]+)/);
    if (ns) imported.set(ns[1], { mod, name: '*' });
    const named = clause.match(/\{([^}]*)\}/);
    if (named) for (const part of named[1].split(',').map(s => s.trim()).filter(Boolean)) {
      const [nm, local] = part.split(/\s+as\s+/).map(s => s.trim());
      imported.set(local || nm, { mod, name: nm });
      if (idx && !idx.exportSet.has(nm)) {
        const sg = suggest(nm, idx.exportSet);
        errors.push(`line ${line}: '${nm}' is not exported by ${mod} v${idx.version}${sg.length ? ` (did you mean ${sg.join(', ')}?)` : ''}`);
      }
    }
    if (!idx) warnings.push(`no API index loaded for ${mod}: imports from it could not be verified`);
  }

  // roots: imported identifiers that are consts (world, system, ...) or classes/enums with static members
  for (const [local, info] of imported) {
    const idx = idxMap[info.mod]; if (!idx || info.name === '*') continue;
    let type = idx.consts[info.name] || (idx.classes[info.name] ? info.name : null);
    if (!type) continue;
    const re = new RegExp('(?<![\\w$.])' + esc(local) + '((?:\\??\\.[A-Za-z_$][\\w$]*)+)', 'g');
    while ((m = re.exec(src))) {
      let cur = type, path = local;
      for (const part of m[1].replace(/\?/g, '').slice(1).split('.')) {
        if (!cur || !idx.classes[cur]) break;
        const mem = getMember(idx, cur, part);
        if (!mem) {
          const sg = suggest(part, allMemberNames(idx, cur));
          errors.push(`line ${lineOf(m.index)}: '${path}.${part}' does not exist in ${info.mod} v${idx.version}${sg.length ? ` (did you mean ${sg.join(', ')}?)` : ''}`);
          break;
        }
        cur = mem.method ? null : mem.type; path += '.' + part;
      }
    }
  }
  // used but not imported
  for (const idx of Object.values(idxMap)) for (const cname of Object.keys(idx.consts)) {
    if (imported.has(cname)) continue;
    if (new RegExp('(?<![\\w$.])' + esc(cname) + '\\.[A-Za-z_$]').test(src) && !new RegExp('\\b(?:const|let|var|function|class)\\s+' + esc(cname) + '\\b').test(src))
      errors.push(`'${cname}' is used but not imported from ${idx.module}`);
  }

  // unknown members anywhere (warning only: type of the receiver is unknown statically)
  const idxs = Object.values(idxMap);
  if (idxs.length) {
    const known = new Set();
    idxs.forEach(i => Object.values(i.classes).forEach(c => Object.keys(c.members).forEach(k => known.add(k))));
    const builtin = new Set();
    [Object.prototype, Array.prototype, String.prototype, Map.prototype, Set.prototype, Function.prototype, Promise.prototype, Date.prototype, RegExp.prototype, Number.prototype, Object, Array, Math, JSON, Number, Promise, console, Symbol]
      .forEach(o => Object.getOwnPropertyNames(o).forEach(k => builtin.add(k)));
    const declared = new Set();
    const reId = /(?<![\w$.])([A-Za-z_$][\w$]*)/g;
    while ((m = reId.exec(src))) declared.add(m[1]);
    const reMem = /\.\s*([A-Za-z_$][\w$]*)/g;
    const seen = new Set();
    while ((m = reMem.exec(src))) {
      const n = m[1];
      if (known.has(n) || builtin.has(n) || declared.has(n) || seen.has(n)) continue;
      seen.add(n);
      const sg = suggest(n, known);
      if (seen.size <= 8) warnings.push(`line ${lineOf(m.index)}: '.${n}' is not a known API member${sg.length ? ` (similar: ${sg.join(', ')})` : ''} - verify it`);
    }
  }
  return { errors: errors.slice(0, 15), warnings: warnings.slice(0, 10) };
}

/* ---------- manifest ---------- */

function moduleVersion(v) {
  if (!v) return null;
  const base = String(v).split('-')[0];
  return /-beta/.test(String(v)) ? base + '-beta' : base;
}
function usedModules(files) {
  const mods = new Set();
  for (const f of files) {
    if (!/\.m?js$/.test(f.path)) continue;
    const re = /from\s*['"](@minecraft\/[\w-]+)['"]/g; let m;
    while ((m = re.exec(f.content))) mods.add(m[1]);
  }
  return [...mods];
}
function buildManifest({ request, files, idxMap, cfg, prev }) {
  const deps = []; const notes = [];
  for (const mod of usedModules(files)) {
    const fromIdx = idxMap[mod] && moduleVersion(idxMap[mod].version);
    const fb = cfg.bedrock.fallbackModuleVersions[mod];
    const version = fromIdx || fb;
    if (!version) throw new Error(`Unknown API version for ${mod}; run /bedrock-index first.`);
    if (!fromIdx) notes.push(`manifest dependency ${mod}@${version} comes from config fallback, NOT from an API index - adjust it to your game version`);
    deps.push({ module_name: mod, version });
  }
  let headerUuid, moduleUuid;
  try { const p = JSON.parse(prev); headerUuid = p.header.uuid; moduleUuid = p.modules[0].uuid; } catch (_) {}
  const manifest = {
    format_version: 2,
    header: { name: String(request).replace(/\s+/g, ' ').slice(0, 40), description: 'Generated by STOLASO AI', uuid: headerUuid || crypto.randomUUID(), version: [1, 0, 0], min_engine_version: cfg.bedrock.minEngineVersion },
    modules: [{ type: 'script', language: 'javascript', uuid: moduleUuid || crypto.randomUUID(), version: [1, 0, 0], entry: 'scripts/main.js' }],
    dependencies: deps
  };
  return { content: JSON.stringify(manifest, null, 2) + '\n', notes };
}
function validateManifest(files) {
  const errors = [];
  const mf = files.find(f => f.path === 'manifest.json');
  if (!mf) return ['manifest.json is missing'];
  let j; try { j = JSON.parse(mf.content); } catch (e) { return [`manifest.json is not valid JSON: ${e.message}`]; }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!j.header || !uuid.test(j.header.uuid || '')) errors.push('manifest header.uuid invalid');
  const mod = (j.modules || [])[0];
  if (!mod || mod.type !== 'script' || !uuid.test(mod.uuid || '')) errors.push('manifest script module invalid');
  else if (!files.some(f => f.path === mod.entry)) errors.push(`manifest entry '${mod.entry}' does not exist`);
  if (j.header && mod && j.header.uuid === mod.uuid) errors.push('header and module uuid must differ');
  if (!(j.dependencies || []).some(d => d.module_name === '@minecraft/server')) errors.push("manifest does not depend on '@minecraft/server'");
  return errors;
}

module.exports = { parseDts, indexFromNodeModules, indexFromFile, loadIndexes, buildDigest, validateScript, buildManifest, validateManifest, usedModules };
