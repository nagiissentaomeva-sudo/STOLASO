'use strict';
/** Project/file management inside the workspace. Every path is validated; nothing can escape the workspace. */
const fs = require('fs');
const path = require('path');
const { safeJoin, normPath, slug, rmrf } = require('./util');
const { createZip } = require('./zip');
const { LANGS, langFromPath } = require('./languages');

const META = '.stolaso-meta.json';
const IGNORE_DIRS = new Set(['.stolaso-build', '__pycache__', 'node_modules', '.git', 'obj', 'bin']);
const MAX_READ = 1024 * 1024, MAX_WRITE = 2 * 1024 * 1024, MAX_FILES = 2000;
const TEXT_EXTS = new Set(['py', 'js', 'mjs', 'cjs', 'html', 'htm', 'css', 'cpp', 'cc', 'cxx', 'h', 'hpp', 'java', 'cs', 'json', 'md', 'txt', 'xml', 'csproj', 'yml', 'yaml', 'toml', 'sh', 'bat', 'lang']);

function writeMeta(dir, data) {
  try {
    let old = {}; try { old = JSON.parse(fs.readFileSync(path.join(dir, META), 'utf8')); } catch (_) {}
    fs.writeFileSync(path.join(dir, META), JSON.stringify({ ...old, ...data, updated: new Date().toISOString() }, null, 2));
  } catch (_) { /* meta is best effort */ }
}
function readMeta(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, META), 'utf8')); } catch (_) { return {}; } }

function walk(root, rel = '', out = []) {
  for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (out.length >= MAX_FILES) break;
    if (ent.isSymbolicLink()) continue;
    const r = rel ? rel + '/' + ent.name : ent.name;
    if (ent.isDirectory()) { if (!IGNORE_DIRS.has(ent.name)) walk(root, r, out); }
    else if (ent.isFile() && !ent.name.startsWith('.stolaso-')) out.push({ path: r, size: fs.statSync(path.join(root, r)).size });
  }
  return out;
}

function detectLanguage(files) {
  const paths = files.map(f => f.path);
  try {
    const m = JSON.parse((files.find(f => f.path === 'manifest.json') || {}).content || 'null');
    if (m && (m.modules || []).some(x => x.type === 'script')) return 'bedrock';
  } catch (_) {}
  const has = e => paths.some(p => p.toLowerCase().endsWith('.' + e));
  const web = ['html', 'css', 'js'].filter(has).length;
  if (has('html') && web >= 2) return 'web';
  for (const k of ['python', 'java', 'csharp', 'cpp', 'javascript', 'html', 'css']) if (paths.some(p => langFromPath(p) === k)) return k;
  return null;
}

class ProjectStore {
  constructor(cfg) { this.root = path.resolve(cfg.workspace); fs.mkdirSync(this.root, { recursive: true }); }

  _id(id) { if (!/^[A-Za-z0-9][\w.-]{0,120}$/.test(String(id))) throw new Error('Invalid project id'); return id; }
  dir(id) {
    const d = path.join(this.root, this._id(id));
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Error('Project not found');
    if (fs.realpathSync(d) !== path.join(fs.realpathSync(this.root), id)) throw new Error('Project not found');
    return d;
  }
  _file(id, rel, mustExist) {
    const d = this.dir(id);
    const p = normPath(rel);
    if (p.split('/').some(s => s.startsWith('.stolaso-') || IGNORE_DIRS.has(s))) throw new Error('Path not allowed');
    const full = safeJoin(d, p);
    if (mustExist) {
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error('File not found');
      if (!fs.realpathSync(full).startsWith(fs.realpathSync(d) + path.sep)) throw new Error('Path not allowed');
    }
    return { dir: d, full, rel: p };
  }

  list() {
    return fs.readdirSync(this.root, { withFileTypes: true }).filter(e => e.isDirectory() && /^[A-Za-z0-9][\w.-]*$/.test(e.name)).map(e => {
      const d = path.join(this.root, e.name), m = readMeta(d);
      return { id: e.name, title: m.title || m.request || e.name, language: m.language || null, status: m.status || null, updated: m.updated || fs.statSync(d).mtime.toISOString() };
    }).sort((a, b) => b.updated.localeCompare(a.updated));
  }
  create(title, language) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    let id = `${stamp}-${slug(title || 'project')}`, n = 1;
    while (fs.existsSync(path.join(this.root, id))) id = `${stamp}-${slug(title || 'project')}-${++n}`;
    fs.mkdirSync(path.join(this.root, id), { recursive: true });
    writeMeta(path.join(this.root, id), { title: String(title || 'project').slice(0, 120), language: language || null, status: null });
    return id;
  }
  meta(id) { return readMeta(this.dir(id)); }
  tree(id) { return walk(this.dir(id)).sort((a, b) => a.path.localeCompare(b.path)); }
  read(id, rel) {
    const { full, rel: p } = this._file(id, rel, true);
    const st = fs.statSync(full);
    if (st.size > MAX_READ) throw new Error(`File too large to open (${st.size} bytes)`);
    const buf = fs.readFileSync(full);
    if (buf.includes(0)) throw new Error('Binary file: cannot be shown in the editor');
    return { path: p, size: st.size, content: buf.toString('utf8'), language: langFromPath(p) };
  }
  write(id, rel, content) {
    if (typeof content !== 'string') throw new Error('content must be a string');
    if (Buffer.byteLength(content) > MAX_WRITE) throw new Error('File too large (max 2 MB)');
    const { dir, full, rel: p } = this._file(id, rel, false);
    if (!TEXT_EXTS.has(path.extname(p).slice(1).toLowerCase()) && path.extname(p)) throw new Error('This file type cannot be written from the editor');
    if (this.tree(id).length >= MAX_FILES && !fs.existsSync(full)) throw new Error('Too many files in project');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (fs.existsSync(path.dirname(full)) && !fs.realpathSync(path.dirname(full)).startsWith(fs.realpathSync(dir))) throw new Error('Path not allowed');
    fs.writeFileSync(full, content, 'utf8');
    writeMeta(dir, { status: null, edited: true });
    return { path: p };
  }
  remove(id, rel) { const { full } = this._file(id, rel, true); fs.unlinkSync(full); writeMeta(this.dir(id), { status: null }); }
  rename(id, from, to) {
    const a = this._file(id, from, true), b = this._file(id, to, false);
    if (fs.existsSync(b.full)) throw new Error('Target already exists');
    fs.mkdirSync(path.dirname(b.full), { recursive: true });
    fs.renameSync(a.full, b.full);
    return { path: b.rel };
  }
  removeProject(id) { rmrf(this.dir(id)); }

  /** Text files of a project (for verification / the model). */
  readAll(id) {
    const d = typeof id === 'string' && path.isAbsolute(id) ? id : this.dir(id);
    const files = [];
    for (const f of walk(d)) {
      const ext = path.extname(f.path).slice(1).toLowerCase();
      if (!TEXT_EXTS.has(ext) || f.size > MAX_READ) continue;
      const buf = fs.readFileSync(path.join(d, f.path));
      if (!buf.includes(0)) files.push({ path: f.path, content: buf.toString('utf8') });
    }
    return files;
  }
  languageOf(id) { return detectLanguage(this.readAll(id)); }

  exportZip(id) {
    const d = this.dir(id);
    const entries = walk(d).map(f => ({ name: `${id}/${f.path}`, data: fs.readFileSync(path.join(d, f.path)) }));
    if (!entries.length) throw new Error('Project is empty');
    return { filename: `${id}.zip`, data: createZip(entries) };
  }
}

module.exports = { ProjectStore, writeMeta, readMeta, detectLanguage, META };
