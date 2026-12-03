'use strict';
/**
 * Static anti-hallucination guard for JavaScript.
 * Checks that Node built-in modules and standard globals really have the members the code uses,
 * by comparing against the REAL objects of the Node runtime that is executing this program.
 */
const { builtinModules } = require('module');

const GLOBALS = ['Math', 'JSON', 'Object', 'Array', 'Number', 'String', 'Promise', 'Reflect', 'Date', 'Symbol', 'console', 'process', 'Buffer', 'Intl', 'BigInt', 'Set', 'Map'];

function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/.*$/gm, m => ' '.repeat(m.length));
}
function loadBuiltin(name) {
  const n = name.replace(/^node:/, '');
  if (!builtinModules.includes(n)) return null;
  try { return require(n); } catch (_) { return null; }
}
function splitNames(list) {
  return list.split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const parts = s.split(/\s+as\s+|\s*:\s*/);
    const clean = x => (x || '').trim().replace(/\s*=.*$/, '');
    return { imported: clean(parts[0]), local: clean(parts[1] || parts[0]) };
  });
}
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function guardJs(code) {
  const src = stripComments(code);
  const issues = [];
  const env = new Map();
  const lineOf = i => src.slice(0, i).split('\n').length;
  const declCount = n => (src.match(new RegExp('\\b(?:const|let|var|function|class)\\s+' + esc(n) + '\\b', 'g')) || []).length;
  let m;

  const reDef = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([\w:/.-]+)['"]\s*\)/g;
  while ((m = reDef.exec(src))) { const mod = loadBuiltin(m[2]); if (mod) env.set(m[1], { mod, label: m[1] }); }

  const reDes = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([\w:/.-]+)['"]\s*\)/g;
  while ((m = reDes.exec(src))) {
    const mod = loadBuiltin(m[2]); if (!mod) continue;
    for (const { imported, local } of splitNames(m[1])) {
      if (!(imported in mod)) issues.push(`line ${lineOf(m.index)}: '${imported}' does not exist in Node module '${m[2]}'`);
      else env.set(local, { mod: mod[imported], label: local });
    }
  }
  const reImp = /import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+['"]([\w:/.-]+)['"]/g;
  while ((m = reImp.exec(src))) { const mod = loadBuiltin(m[2]); if (mod) env.set(m[1], { mod, label: m[1] }); }
  const reImpN = /import\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*['"]([\w:/.-]+)['"]/g;
  while ((m = reImpN.exec(src))) {
    const mod = loadBuiltin(m[2]); if (!mod) continue;
    for (const { imported, local } of splitNames(m[1])) {
      if (!(imported in mod)) issues.push(`line ${lineOf(m.index)}: '${imported}' is not exported by Node module '${m[2]}'`);
      else env.set(local, { mod: mod[imported], label: local });
    }
  }
  for (const g of GLOBALS) if (!env.has(g) && declCount(g) === 0 && globalThis[g] !== undefined) env.set(g, { mod: globalThis[g], label: g });

  for (const [name, { mod, label }] of env) {
    if (declCount(name) > 1) continue; // shadowed
    const re = new RegExp('(?<![\\w$.])' + esc(name) + '((?:\\.[A-Za-z_$][\\w$]*)+)', 'g');
    while ((m = re.exec(src))) {
      let cur = mod, p = label;
      for (const part of m[1].slice(1).split('.')) {
        if (cur === null || (typeof cur !== 'object' && typeof cur !== 'function')) break;
        if (!(part in cur)) { issues.push(`line ${lineOf(m.index)}: '${p}.${part}' does not exist (not part of this Node.js runtime)`); break; }
        cur = cur[part]; p += '.' + part;
        if (p === 'process.env') break;
      }
    }
  }
  return [...new Set(issues)].slice(0, 15);
}

module.exports = { guardJs };
