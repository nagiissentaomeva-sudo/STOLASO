/* Pure helpers shared by the browser UI and the Node tests (no DOM access here). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StolasoLib = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const KW = {
    js: 'async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield true false null undefined',
    py: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda None nonlocal not or pass raise return try while with yield True False self',
    cpp: 'alignas auto bool break case catch char class const constexpr continue default delete do double else enum explicit extern false float for friend goto if inline int long namespace new noexcept nullptr operator private protected public return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void volatile while include define std',
    java: 'abstract boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long new null package private protected public return short static super switch this throw throws try void volatile while true false var record',
    cs: 'abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while',
    css: 'important',
    json: 'true false null',
    html: ''
  };
  const SETS = {};
  Object.keys(KW).forEach(k => { SETS[k] = new Set(KW[k].split(' ').filter(Boolean)); });

  const STR = /"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?/y;
  const NUM = /\b(?:0[xX][\da-fA-F]+|\d+\.?\d*(?:[eE][+-]?\d+)?)\b/y;
  const ID = /[A-Za-z_$][\w$]*/y;
  const RULES = {
    js: [['com', /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y], ['str', /"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|`(?:\\[\s\S]|[^`\\])*`?/y], ['num', NUM], ['id', ID]],
    py: [['com', /#[^\n]*/y], ['str', /"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?/y], ['num', NUM], ['id', ID]],
    cpp: [['com', /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y], ['str', STR], ['num', NUM], ['id', ID]],
    css: [['com', /\/\*[\s\S]*?(?:\*\/|$)/y], ['str', STR], ['num', /#[\da-fA-F]{3,8}\b|\b\d+\.?\d*(?:px|em|rem|%|vh|vw|ms|s|deg)?/y], ['id', /[A-Za-z_-][\w-]*/y]],
    html: [['com', /<!--[\s\S]*?(?:-->|$)/y], ['tag', /<\/?[A-Za-z][\w:-]*|\/?>/y], ['str', /"[^"\n]*"?|'[^'\n]*'?/y], ['id', ID]],
    json: [['str', /"(?:\\[\s\S]|[^"\\\n])*"?/y], ['num', /-?\b\d+\.?\d*(?:[eE][+-]?\d+)?\b/y], ['id', ID]]
  };
  const EXT = { py: 'py', js: 'js', mjs: 'js', cjs: 'js', html: 'html', htm: 'html', css: 'css', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', hpp: 'cpp', java: 'java', cs: 'cs', json: 'json', md: 'txt', txt: 'txt' };
  const FAMILY = { java: 'cpp', cs: 'cpp' };

  function langOf(path) { const m = /\.([A-Za-z0-9]+)$/.exec(path || ''); return (m && EXT[m[1].toLowerCase()]) || 'txt'; }
  function fenceLang(l) {
    l = String(l || '').toLowerCase();
    const map = { python: 'py', py: 'py', javascript: 'js', js: 'js', node: 'js', mjs: 'js', html: 'html', css: 'css', cpp: 'cpp', 'c++': 'cpp', c: 'cpp', java: 'java', csharp: 'cs', cs: 'cs', 'c#': 'cs', json: 'json' };
    return map[l] || 'txt';
  }

  /** @returns {{t:string,v:string}[]} token list; concatenating all v gives back the input exactly. */
  function tokenize(code, lang) {
    code = String(code);
    const rules = RULES[FAMILY[lang] || lang];
    if (!rules || code.length > 150000) return [{ t: 'plain', v: code }];
    const set = SETS[lang] || new Set();
    const out = [];
    let plain = '', i = 0;
    const flush = () => { if (plain) { out.push({ t: 'plain', v: plain }); plain = ''; } };
    outer: while (i < code.length) {
      for (const [type, re] of rules) {
        re.lastIndex = i;
        const m = re.exec(code);
        if (m && m[0].length) {
          let t = type;
          if (type === 'id') {
            if (set.has(m[0])) t = 'kw';
            else if (code[i + m[0].length] === '(' && lang !== 'html') t = 'fn';
            else t = 'plain';
          }
          if (t === 'plain') plain += m[0]; else { flush(); out.push({ t, v: m[0] }); }
          i += m[0].length;
          continue outer;
        }
      }
      plain += code[i++];
    }
    flush();
    return out;
  }

  /** Splits chat text into plain text and fenced code blocks. */
  function splitBlocks(text) {
    const out = [];
    const re = /```([\w+#.-]*)[^\S\n]*\n([\s\S]*?)(?:```|$)/g;
    let last = 0, m;
    text = String(text || '');
    while ((m = re.exec(text))) {
      if (m.index > last) out.push({ type: 'text', text: text.slice(last, m.index) });
      out.push({ type: 'code', lang: m[1] || '', text: m[2].replace(/\n$/, '') });
      last = m.index + m[0].length;
      if (m[0].length === 0) re.lastIndex++;
    }
    if (last < text.length) out.push({ type: 'text', text: text.slice(last) });
    return out;
  }

  function formatSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }

  const STATUS_TEXT = { TESTED: 'Testten geçti', RAN: 'Çalıştırıldı', COMPILED: 'Derlendi', SYNTAX_OK: 'Sözdizimi doğru', UNVERIFIED: 'Doğrulanmadı', FAILED: 'Başarısız' };
  const statusText = s => STATUS_TEXT[s] || String(s || '');

  /** Builds a nested folder structure out of flat "a/b/c.txt" paths. */
  function buildTree(files) {
    const root = { dirs: {}, files: [] };
    for (const f of files) {
      const parts = f.path.split('/');
      let n = root;
      for (const p of parts.slice(0, -1)) n = n.dirs[p] || (n.dirs[p] = { dirs: {}, files: [] });
      n.files.push({ name: parts[parts.length - 1], path: f.path, size: f.size });
    }
    return root;
  }

  return { tokenize, langOf, fenceLang, splitBlocks, formatSize, statusText, buildTree };
});
