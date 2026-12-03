'use strict';
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./config');
const { LLM } = require('./llm');
const { LANGS, langFromPath, pickFiles, extOf } = require('./languages');
const { stripThink, extractBlocks, extractJson, findPlaceholders } = require('./extract');
const { detectIntent, llmIntent } = require('./intent');
const prompts = require('./prompts');
const { verify, isTestFile } = require('./verify');
const { signatures, validatePlan, WEB_FALLBACK } = require('./project');
const bedrock = require('./bedrock');
const { label, format } = require('./report');
const { writeFiles, slug, normPath, safeJoin } = require('./util');

const CODE_EXTS = new Set(['py', 'js', 'mjs', 'cjs', 'html', 'htm', 'css', 'cpp', 'cc', 'cxx', 'h', 'hpp', 'java', 'cs']);

class StolasoCodeEngine {
  /**
   * @param {object} options
   *   config  - overrides for defaults (see src/config.js)
   *   llm     - optional async (messages, opts) => string | {text, truncated}; reuse your already loaded Qwen
   *   onProgress - (message) => void
   */
  constructor(options = {}) {
    this.cfg = loadConfig(options.config);
    this.llm = new LLM(this.cfg, options.llm);
    this.progress = options.onProgress || (() => {});
    this.idxMap = bedrock.loadIndexes(this.cfg);
  }

  say(m) { try { this.progress(m); } catch (_) {} }
  close() { this.llm.close(); }

  /* ------------------------------------------------------------------ */
  /* public API                                                         */
  /* ------------------------------------------------------------------ */

  /** Natural-language entry point. */
  async handle(text, opts = {}) {
    let it = detectIntent(text);
    if (opts.language) it.language = opts.language;
    const replyLang = opts.replyLang || it.replyLang;
    const common = { replyLang, run: opts.run, tests: opts.tests, onToken: opts.onToken };

    const src = this._findSources(text);
    if (src.files.length) {
      const language = opts.language || src.language || langFromPath(src.files[0].path);
      if (!language) return this._needs('language', replyLang);
      return this.fixExisting({ ...common, files: src.files, errorText: src.errorText, request: text, language });
    }
    if (!it.language) {
      this.say(replyLang === 'tr' ? 'Dil belirleniyor...' : 'Detecting language...');
      const li = await llmIntent(this.llm, text);
      if (li && LANGS[li.language]) { it.language = li.language; if (li.task === 'project') it.task = 'project'; }
    }
    if (!it.language) return this._needs('language', replyLang);
    if (it.language === 'bedrock') return this.bedrock({ ...common, request: text });
    if (it.task === 'project' || it.language === 'web') return this.project({ ...common, request: text, language: it.language });
    return this.generate({ ...common, request: text, language: it.language });
  }

  async generate({ request, language, replyLang = 'tr', run, tests, onToken }) {
    this._checkLang(language);
    const useTests = !!(tests ?? this.cfg.tests.enabled) && LANGS[language].testable;
    const messages = prompts.generate({ request, language, replyLang, tests: useTests });
    this.say(replyLang === 'tr' ? 'Model kod üretiyor...' : 'Model is writing code...');
    let parsed = await this._askForFiles(messages, language, onToken);
    if (!parsed.files.length) return this._fail('generate', language, request, replyLang, 'The model did not return any code block.');
    let files = parsed.files;
    if (useTests) files = await this._withTests(files, language, replyLang);
    return this._refine({ task: 'generate', request, language, replyLang, files, run, tests: useTests, initialErrors: parsed.errors });
  }

  async project({ request, language, replyLang = 'tr', run, tests, onToken }) {
    this._checkLang(language);
    this.say(replyLang === 'tr' ? 'Proje planlanıyor...' : 'Planning the project...');
    let plan = null, lastErr = '';
    for (let i = 0; i < 2 && !plan; i++) {
      const r = await this.ask(prompts.plan({ request, language, replyLang, maxFiles: this.cfg.maxProjectFiles }));
      try { plan = validatePlan(extractJson(r.text), this.cfg.maxProjectFiles); } catch (e) { lastErr = e.message; }
    }
    if (!plan && language === 'web') plan = validatePlan(WEB_FALLBACK, this.cfg.maxProjectFiles);
    if (!plan) return this._fail('project', language, request, replyLang, `Could not obtain a valid file plan (${lastErr}).`);

    const files = [];
    const errors = [];
    for (let i = 0; i < plan.files.length; i++) {
      const pf = plan.files[i];
      this.say(`${replyLang === 'tr' ? 'Dosya' : 'File'} ${i + 1}/${plan.files.length}: ${pf.path}`);
      const others = files.map(f => ({ path: f.path, sigs: signatures(f) }));
      const messages = prompts.planFile({ request, language, replyLang, plan, file: pf, others });
      const r = await this.ask(messages, { onToken });
      const blocks = extractBlocks(r.text).filter(b => b.content.trim());
      const block = blocks.find(b => b.path === pf.path) || blocks[0];
      if (!block) { errors.push({ file: pf.path, text: 'The model returned no code for this file.' }); files.push({ path: pf.path, content: '' }); continue; }
      if (block.unterminated || r.truncated) errors.push({ file: pf.path, text: 'Output was cut off (token limit); file is incomplete.' });
      files.push({ path: pf.path, content: block.content });
    }
    let all = files;
    if ((tests ?? this.cfg.tests.enabled) && LANGS[language].testable && files.reduce((a, f) => a + f.content.length, 0) < 6000) all = await this._withTests(files, language, replyLang);
    return this._refine({ task: 'project', request, language, replyLang, files: all, run, tests: !!(tests ?? this.cfg.tests.enabled), initialErrors: errors, notes: plan.run ? [`run: ${plan.run}`] : [] });
  }

  async bedrock({ request, replyLang = 'tr', onToken }) {
    const hasIdx = !!this.idxMap['@minecraft/server'];
    const notes = [], warnings = [];
    if (!hasIdx) warnings.push(replyLang === 'tr'
      ? "API referansı yüklü DEĞİL: kod /bedrock-index ile doğrulanamaz. Önce 'npm i @minecraft/server @minecraft/server-ui --prefix ~/mcapi' sonra '/bedrock-index ~/mcapi'."
      : "No API index loaded: code cannot be validated. Run 'npm i @minecraft/server @minecraft/server-ui --prefix ~/mcapi' then '/bedrock-index ~/mcapi'.");
    const digest = hasIdx ? bedrock.buildDigest(request, this.idxMap, this.cfg) : '';
    const extra = prompts.bedrockRules(digest, hasIdx);
    this.say(replyLang === 'tr' ? 'Bedrock eklentisi üretiliyor (API referansıyla)...' : 'Writing Bedrock add-on (grounded in the API reference)...');
    const messages = [
      { role: 'system', content: prompts.system('bedrock', replyLang, extra) },
      { role: 'user', content: request }
    ];
    const parsed = await this._askForFiles(messages, 'bedrock', onToken);
    if (!parsed.files.length) return this._fail('bedrock', 'bedrock', request, replyLang, 'The model did not return any code block.');
    const result = await this._refine({
      task: 'bedrock', request, language: 'bedrock', replyLang, files: this._bedrockNormalize(parsed.files),
      initialErrors: parsed.errors, bedrockMode: true, extra,
      finalize: files => this._bedrockFinalize(files, request, notes)
    });
    result.warnings.push(...warnings);
    result.notes.push(...notes);
    return result;
  }

  async fixExisting({ files, errorText = '', request, language, replyLang = 'tr', run, tests }) {
    this._checkLang(language);
    this.say(replyLang === 'tr' ? 'Mevcut kod analiz ediliyor...' : 'Analysing existing code...');
    const initial = errorText.trim() ? [{ file: null, text: errorText.trim() }] : [];
    return this._refine({ task: 'fix', request: request || 'Fix the code', language, replyLang, files, run, tests: !!tests, initialErrors: initial });
  }

  /** Index @minecraft/* type definitions from <dir>/node_modules. */
  indexBedrock(dir) {
    const r = bedrock.indexFromNodeModules(this.cfg, dir);
    this.idxMap = bedrock.loadIndexes(this.cfg);
    return r;
  }
  indexBedrockFile(moduleName, dtsPath, version) {
    const r = bedrock.indexFromFile(this.cfg, moduleName, dtsPath, version);
    this.idxMap = bedrock.loadIndexes(this.cfg);
    return r;
  }

  format(result, lang) { return format(result, lang); }

  /* ------------------------------------------------------------------ */
  /* internals                                                          */
  /* ------------------------------------------------------------------ */

  _checkLang(language) { if (!LANGS[language]) throw new Error(`Unsupported language: ${language}`); }
  _needs(what, lang) {
    return { needs: what, status: 'FAILED', files: [], message: lang === 'tr'
      ? 'Hangi programlama dilini istediğini anlayamadım. Dili belirt (python, javascript, html, css, cpp, java, csharp, bedrock) veya --lang kullan.'
      : 'I could not tell which language you want. Name it (python, javascript, html, css, cpp, java, csharp, bedrock) or use --lang.' };
  }
  _newDir(request) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    return path.join(this.cfg.workspace, `${stamp}-${slug(request)}`);
  }

  /** LLM call that transparently continues when the token limit cuts the answer. */
  async ask(messages, opts = {}) {
    this._budgetWarn(messages);
    let r = await this.llm.chat(messages, opts);
    let out = stripThink(r.text), truncated = r.truncated, n = 0;
    while (truncated && n < this.cfg.maxContinuations) {
      n++;
      this.say(`Output was cut off, continuing (${n}/${this.cfg.maxContinuations})...`);
      const more = await this.llm.chat([...messages, { role: 'assistant', content: out },
        { role: 'user', content: 'Continue EXACTLY where you stopped. Output only the remaining text; do not repeat anything and do not open a new code fence.' }], opts);
      out += stripThink(more.text).replace(/^\s*```[^\n]*\n/, '');
      truncated = more.truncated;
    }
    return { text: out, truncated };
  }

  _budgetWarn(messages) {
    if (this.llm.custom) return;
    const chars = messages.reduce((a, m) => a + m.content.length, 0);
    const room = (this.cfg.server.ctx - this.cfg.generation.maxTokens) * 3;
    if (chars > room) this.say(`Warning: prompt (~${Math.round(chars / 3)} tokens) may not fit server.ctx=${this.cfg.server.ctx}; raise ctx in the config.`);
  }

  async _askForFiles(messages, language, onToken) {
    let r = await this.ask(messages, { onToken });
    let parsed = this._parse(r.text, language, r.truncated);
    if (!parsed.files.length) {
      this.say('No code block found, asking again...');
      r = await this.ask([...messages, { role: 'assistant', content: r.text }, { role: 'user', content: 'You did not use the required format. Reply again with ONLY "### FILE: path" lines each followed by a fenced code block.' }], { onToken });
      parsed = this._parse(r.text, language, r.truncated);
    }
    return parsed;
  }

  _parse(text, language, truncated) {
    const blocks = extractBlocks(text);
    const files = pickFiles(blocks, language);
    const errors = [];
    files.forEach((f, i) => {
      if (f.unterminated || (truncated && i === files.length - 1))
        errors.push({ file: f.path, text: 'Output was cut off (token limit): this file is incomplete.' });
    });
    return { files: files.map(({ path: p, content }) => ({ path: normPath(p), content })), errors };
  }

  async _withTests(files, language, replyLang) {
    this.say(replyLang === 'tr' ? 'Test dosyası üretiliyor...' : 'Writing tests...');
    const r = await this.ask(prompts.testFile({ files, language, replyLang }));
    const blocks = extractBlocks(r.text).filter(b => b.content.trim());
    if (!blocks.length) return files;
    const name = language === 'python' ? 'test_main.py' : 'main.test.js';
    const t = blocks[0];
    const p = t.path && (language === 'python' ? /(^|\/)test_[^/]*\.py$/ : /\.test\.[cm]?js$/).test(t.path) ? t.path : name;
    return [...files.filter(f => f.path !== p), { path: p, content: t.content }];
  }

  _blame(errors, files) {
    const set = new Set();
    for (const e of errors) {
      if (e.file) { const f = files.find(x => x.path === e.file); if (f) set.add(f); continue; }
      if (/^Tests failed/.test(e.text)) { files.forEach(f => set.add(f)); continue; }
      for (const f of files) if (e.text.includes(path.basename(f.path))) set.add(f);
    }
    if (!set.size) files.filter(f => !isTestFile(f.path) && f.path !== 'manifest.json' && f.path !== 'package.json').forEach(f => set.add(f));
    return [...set].filter(f => f.path !== 'manifest.json' && f.path !== 'package.json');
  }

  async _fixFiles({ files, errors, request, language, replyLang, extra }) {
    const blamed = this._blame(errors, files);
    const others = files.filter(f => !blamed.includes(f) && f.path !== 'manifest.json').map(f => ({ path: f.path, sigs: signatures(f) }));
    const r = await this.ask(prompts.fix({ files: blamed, errors, request, language, replyLang, others, extra }));
    const got = pickFiles(extractBlocks(r.text), language).filter(g => !g.unterminated && g.content.trim());
    const out = files.map(f => ({ ...f }));
    let applied = 0;
    for (const g of got) {
      const i = out.findIndex(f => f.path === normPath(g.path));
      if (i >= 0) { out[i].content = g.content; applied++; }
      else if (got.length === 1 && blamed.length === 1) { out.find(f => f.path === blamed[0].path).content = g.content; applied++; }
      else out.push({ path: normPath(g.path), content: g.content });
    }
    if (!applied) this.say('The model returned no usable fix.');
    return out;
  }

  _bedrockNormalize(files) {
    return files.filter(f => !/(^|\/)manifest\.json$/.test(f.path))
      .map(f => ({ path: /^scripts\//.test(f.path) ? f.path : 'scripts/' + f.path, content: f.content }));
  }
  _bedrockFinalize(files, request, notes) {
    let code = this._bedrockNormalize(files);
    if (!code.some(f => f.path === 'scripts/main.js')) {
      const first = code.find(f => /\.js$/.test(f.path));
      if (first && code.length === 1) first.path = 'scripts/main.js';
    }
    const prev = (files.find(f => f.path === 'manifest.json') || {}).content;
    try {
      const m = bedrock.buildManifest({ request, files: code, idxMap: this.idxMap, cfg: this.cfg, prev });
      m.notes.forEach(n => { if (!notes.includes(n)) notes.push(n); });
      code = [{ path: 'manifest.json', content: m.content }, ...code];
    } catch (e) { notes.push(e.message); }
    return code;
  }

  _placeholderErrors(files) {
    const out = [];
    for (const f of files) {
      if (!CODE_EXTS.has(extOf(f.path))) continue;
      if (!f.content.trim()) { out.push({ file: f.path, text: 'File is empty.' }); continue; }
      findPlaceholders(f.content).forEach(m => out.push({ file: f.path, text: `Incomplete code: ${m}. Write the full implementation.` }));
    }
    return out;
  }

  _ensureEsmPackage(files, language) {
    if (language !== 'javascript') return files;
    if (files.some(f => f.path === 'package.json')) return files;
    const esm = files.some(f => /\.js$/.test(f.path) && (/^\s*import\s+(?:[\w*{][^;]*?\s+from\s+)?['"]/m.test(f.content) || /^\s*export\s+(?:default|const|let|var|function|class|async|\{|\*)/m.test(f.content)));
    return esm ? [...files, { path: 'package.json', content: '{\n  "type": "module"\n}\n' }] : files;
  }

  /** generate/fix -> write -> verify loop with a hard attempt limit. */
  async _refine({ task, request, language, replyLang, files, run, tests, initialErrors = [], bedrockMode = false, finalize, extra, notes = [] }) {
    const dir = this._newDir(request);
    const doRun = run ?? this.cfg.run.enabled;
    let errors = initialErrors, attempts = 0, v = null;
    for (;;) {
      if (errors.length) {
        if (attempts >= this.cfg.maxFixAttempts) break;
        attempts++;
        this.say(`${replyLang === 'tr' ? 'Sorun bulundu, düzeltiliyor' : 'Problems found, fixing'} (${attempts}/${this.cfg.maxFixAttempts}): ${errors[0].text.split('\n')[0].slice(0, 90)}`);
        files = await this._fixFiles({ files, errors, request, language, replyLang, extra });
      }
      if (finalize) files = finalize(files);
      if (!bedrockMode) files = this._ensureEsmPackage(files, language);
      writeFiles(dir, files);
      this.say(replyLang === 'tr' ? 'Doğrulanıyor...' : 'Verifying...');
      v = await verify({ dir, files, cfg: this.cfg, run: doRun, tests, idxMap: this.idxMap, bedrockMode });
      errors = [...this._placeholderErrors(files), ...v.errors];
      if (!errors.length) break;
    }
    const status = errors.length ? 'FAILED' : v.status;
    const result = {
      task, language, replyLang, dir, status, label: label(status, replyLang), ok: status !== 'FAILED' && status !== 'UNVERIFIED',
      attempts, files: files.map(f => ({ path: f.path, content: f.content })), errors, warnings: v.warnings,
      notes: [...notes, ...v.notes], checks: v.checks, runOutput: v.runOutput, testOutput: v.testOutput
    };
    return result;
  }

  _fail(task, language, request, replyLang, message) {
    return { task, language, replyLang, dir: null, status: 'FAILED', label: label('FAILED', replyLang), ok: false, attempts: 0, files: [], errors: [{ file: null, text: message }], warnings: [], notes: [], checks: [] };
  }

  /** Finds code the user pasted (fenced) or paths of existing files mentioned in the message. */
  _findSources(text) {
    const files = [];
    let language = null;
    const blocks = extractBlocks(text).filter(b => b.content.trim() && !b.unterminated);
    blocks.forEach((b, i) => {
      const lang = Object.keys(LANGS).find(k => k !== 'web' && k !== 'bedrock' && LANGS[k].fences.includes(b.lang));
      if (!lang && !b.path) return;
      language = language || lang || langFromPath(b.path);
      files.push({ path: b.path || (blocks.length > 1 ? `file${i + 1}.${LANGS[lang].exts[0]}` : LANGS[lang].main), content: b.content });
    });
    const errorText = text.replace(/```[\s\S]*?```/g, '').replace(/\s+/g, ' ').trim();
    if (files.length) return { files, language, errorText };
    const re = /[\w./~-]+\.(?:py|js|mjs|html|css|cpp|cc|h|hpp|java|cs)\b/g;
    for (const p of text.match(re) || []) {
      for (const base of [process.cwd(), this.cfg.workspace]) {
        const full = path.resolve(base, p);
        if (fs.existsSync(full) && fs.statSync(full).isFile() && !files.some(f => f.fullPath === full)) {
          files.push({ path: path.isAbsolute(p) || p.includes('..') ? path.basename(p) : normPath(p), content: fs.readFileSync(full, 'utf8'), fullPath: full });
          break;
        }
      }
    }
    files.forEach(f => delete f.fullPath);
    language = files.length ? langFromPath(files[0].path) : null;
    return { files, language, errorText: text.replace(re, '').replace(/\s+/g, ' ').trim() };
  }
}

function createEngine(options) { return new StolasoCodeEngine(options); }

module.exports = { StolasoCodeEngine, createEngine };
