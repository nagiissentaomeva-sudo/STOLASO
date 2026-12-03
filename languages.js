'use strict';

const LANGS = {
  python:     { label: 'Python',     exts: ['py'],                  main: 'main.py',      fences: ['python', 'py', 'python3'], testable: true },
  javascript: { label: 'JavaScript', exts: ['js', 'mjs', 'cjs'],    main: 'main.js',      fences: ['javascript', 'js', 'node', 'mjs'], testable: true },
  html:       { label: 'HTML',       exts: ['html', 'htm'],         main: 'index.html',   fences: ['html'] },
  css:        { label: 'CSS',        exts: ['css'],                 main: 'style.css',    fences: ['css'] },
  cpp:        { label: 'C++',        exts: ['cpp', 'cc', 'cxx', 'h', 'hpp'], main: 'main.cpp', fences: ['cpp', 'c++', 'cc', 'cxx', 'hpp', 'h'] },
  java:       { label: 'Java',       exts: ['java'],                main: 'Main.java',    fences: ['java'] },
  csharp:     { label: 'C#',         exts: ['cs'],                  main: 'Program.cs',   fences: ['csharp', 'cs', 'c#'] },
  web:        { label: 'HTML+CSS+JS', exts: ['html', 'css', 'js'],  main: 'index.html',   fences: ['html', 'css', 'javascript', 'js'] },
  bedrock:    { label: 'Minecraft Bedrock Script API', exts: ['js'], main: 'scripts/main.js', fences: ['javascript', 'js'] }
};

function extOf(p) { const m = /\.([A-Za-z0-9]+)$/.exec(p); return m ? m[1].toLowerCase() : ''; }

function langFromPath(p) {
  const e = extOf(p);
  for (const k of ['python', 'javascript', 'html', 'css', 'cpp', 'java', 'csharp'])
    if (LANGS[k].exts.includes(e)) return k;
  return null;
}

/** Turn parsed code blocks into files. */
function pickFiles(blocks, language) {
  const spec = LANGS[language];
  const SKIP = new Set(['bash', 'sh', 'shell', 'console', 'text', 'txt', 'zsh', 'cmd', 'powershell']);
  const out = [];
  let idx = 0;
  for (const b of blocks) {
    if (!b.content.trim()) continue;
    if (!b.path && SKIP.has(b.lang)) continue;
    const langOk = b.lang ? spec.fences.includes(b.lang) : true;
    if (!b.path && !langOk) continue;
    out.push({ path: b.path, content: b.content, lang: b.lang, unterminated: b.unterminated });
  }
  const unnamed = out.filter(f => !f.path);
  if (unnamed.length === 1 && !out.some(f => f.path && langFromPath(f.path) === language && language !== 'web')) {
    unnamed[0].path = spec.main;
  }
  for (const f of out) if (!f.path) f.path = `file${++idx}.${spec.exts[0]}`;
  // de-duplicate paths (last one wins)
  const map = new Map();
  for (const f of out) map.set(f.path, f);
  return [...map.values()];
}

module.exports = { LANGS, langFromPath, pickFiles, extOf };
