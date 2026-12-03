'use strict';
const { normPath } = require('./util');

function stripThink(t) {
  t = String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  if (t.includes('</think>')) t = t.slice(t.indexOf('</think>') + 8);
  return t;
}

function pathFromLine(l) {
  const m =
    l.match(/^\s*(?:#{1,6}\s*|\*\*|\/\/\s*|#\s*)?(?:FILE|File|file|Dosya|Path)\s*:\s*`?\*{0,2}([\w@./\\-]+\.\w+)`?\*{0,2}\s*$/) ||
    l.match(/^\s*#{1,6}\s*`?([\w@./-]+\.\w{1,5})`?\s*$/) ||
    l.match(/^\s*\*\*`?([\w@./-]+\.\w{1,5})`?\*\*:?\s*$/);
  return m ? normPath(m[1]) : null;
}

function pathFromInfo(info) {
  if (!info) return null;
  const m = info.match(/(?:title|file|path)\s*=\s*["']?([^"'\s]+)/i);
  if (m) return normPath(m[1]);
  return /^[\w@./-]+\.\w{1,5}$/.test(info.trim()) ? normPath(info.trim()) : null;
}

/** Parses fenced code blocks (optionally preceded by a "### FILE: path" line). */
function extractBlocks(text) {
  const lines = String(text || '').split('\n');
  const blocks = [];
  let cur = null, pending = null;
  for (const line of lines) {
    if (!cur) {
      const open = line.match(/^\s*```+\s*([\w+#.-]*)\s*(.*)$/);
      if (open) {
        cur = { lang: (open[1] || '').toLowerCase(), path: pathFromInfo(open[2]) || pending, lines: [], unterminated: false };
        pending = null;
        continue;
      }
      if (!line.trim()) continue;
      pending = pathFromLine(line);
    } else if (/^\s*```+\s*$/.test(line)) {
      blocks.push(finish(cur)); cur = null;
    } else cur.lines.push(line);
  }
  if (cur) { cur.unterminated = true; blocks.push(finish(cur)); }
  return blocks;
}
function finish(b) {
  return { lang: b.lang, path: b.path, content: b.lines.join('\n').replace(/\s+$/, '') + '\n', unterminated: b.unterminated };
}

function extractJson(text) {
  const s = String(text || '');
  const start = s.search(/[{[]/);
  if (start < 0) return null;
  const open = s[start], close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) {
      const raw = s.slice(start, i + 1);
      try { return JSON.parse(raw); } catch (_) {
        try { return JSON.parse(raw.replace(/,\s*([}\]])/g, '$1')); } catch (_) { return null; }
      }
    }
  }
  return null;
}

const PLACEHOLDERS = [
  [/\bTODO\b/, 'contains TODO'],
  [/\bFIXME\b/, 'contains FIXME'],
  [/^\s*(?:\/\/|#)\s*\.\.\.\s*$/m, 'contains a "..." placeholder comment'],
  [/^\s*\.\.\.\s*$/m, 'contains a bare "..." line'],
  [/your (?:code|implementation|logic) here/i, 'contains "your code here"'],
  [/(?:implement(?:ation)?|code) (?:goes )?here/i, 'contains "implementation here"'],
  [/rest of (?:the )?(?:code|file|implementation|function)/i, 'contains "rest of the code"'],
  [/NotImplementedError|not implemented yet/i, 'contains a not-implemented stub']
];
function findPlaceholders(content) {
  const out = [];
  for (const [re, msg] of PLACEHOLDERS) if (re.test(content)) out.push(msg);
  return out;
}

module.exports = { stripThink, extractBlocks, extractJson, findPlaceholders, pathFromLine };
