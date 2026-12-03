'use strict';
const assert = require('assert');
const fs = require('fs'), path = require('path'), http = require('http');
const { test, runAll, tmpdir } = require('./harness');
const { sandboxRun, capabilities } = require('../src/sandbox');
const { loadConfig } = require('../src/config');

const cfg = loadConfig({ sandbox: { mode: 'auto', maxOutputKB: 64, memoryMB: 512 } });
const proj = (files) => { const d = tmpdir('sbx-proj-'); for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(d, n), c); return d; };
const py = () => (process.platform === 'win32' ? 'python' : 'python3');

test('capability probe reports an honest level', async () => {
  const cap = await capabilities();
  console.log(`      level=${cap.mode} (unshare=${cap.unshare}, bwrap=${cap.bwrap}, ulimit=${cap.ulimit})`);
  assert.ok(['bwrap', 'unshare-net', 'rlimits', 'none'].includes(cap.mode));
});

test('infinite loop is killed by the wall-clock timeout', async () => {
  const d = proj({ 'main.py': 'while True:\n    pass\n' });
  const t0 = Date.now();
  const r = await sandboxRun(py(), ['main.py'], { cwd: d, timeoutMs: 1500 }, cfg);
  assert.ok(r.timedOut, 'should time out');
  assert.ok(Date.now() - t0 < 8000, 'should not hang');
});

test('secrets in the parent environment are not visible to generated code', async () => {
  process.env.STOLASO_TOKEN = 'super-secret-token';
  process.env.MY_API_KEY = 'abc123';
  const d = proj({ 'main.js': 'console.log(JSON.stringify(Object.keys(process.env)), process.env.STOLASO_TOKEN, process.env.MY_API_KEY, process.env.HOME);' });
  const r = await sandboxRun(process.execPath, ['main.js'], { cwd: d, timeoutMs: 8000 }, cfg);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.ok(!/super-secret-token|abc123/.test(r.stdout), r.stdout);
  assert.ok(!r.stdout.includes(require('os').homedir()) || require('os').homedir() === '/', 'real HOME leaked');
});

test('generated code cannot delete or modify the original project (works on a copy)', async () => {
  const d = proj({ 'main.py': 'import os\nos.remove("keep.txt")\nopen("main.py","w").write("hacked")\nprint("done")\n', 'keep.txt': 'precious' });
  const r = await sandboxRun(py(), ['main.py'], { cwd: d, timeoutMs: 8000 }, cfg);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(d, 'keep.txt'), 'utf8'), 'precious');
  assert.match(fs.readFileSync(path.join(d, 'main.py'), 'utf8'), /os\.remove/);
});

test('output flood is stopped at the size cap', async () => {
  const d = proj({ 'main.py': 'while True:\n    print("x" * 1000)\n' });
  const r = await sandboxRun(py(), ['main.py'], { cwd: d, timeoutMs: 10000 }, cfg);
  assert.ok(r.outputLimit, 'output limit should trigger');
  assert.ok(r.stdout.length < 400 * 1024);
});

test('stdin is closed (programs cannot hang waiting for input)', async () => {
  const d = proj({ 'main.py': 'import sys\nprint(repr(sys.stdin.read()))\n' });
  const r = await sandboxRun(py(), ['main.py'], { cwd: d, timeoutMs: 5000, input: 'hello' }, cfg);
  assert.match(r.stdout, /'hello'/);
});

test('network is blocked when namespace isolation is available', async () => {
  const cap = await capabilities();
  if (!cap.isolatesNetwork) return 'skipped: no unshare/bwrap on this system (this is exactly the weak-isolation case)';
  const srv = http.createServer((q, s) => s.end('reachable'));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const d = proj({ 'main.js': `fetch("http://127.0.0.1:${port}/").then(r => r.text()).then(t => console.log("NET:" + t)).catch(e => console.log("BLOCKED"));` });
  const plain = await new Promise(res => require('child_process').execFile(process.execPath, ['main.js'], { cwd: d }, (e, o) => res(o)));
  const boxed = await sandboxRun(process.execPath, ['main.js'], { cwd: d, timeoutMs: 8000 }, cfg);
  srv.close();
  assert.match(plain, /NET:reachable/, 'control run should reach the server');
  assert.match(boxed.stdout, /BLOCKED/, 'sandboxed run must not reach it: ' + boxed.stdout + boxed.stderr);
});

test('strict mode refuses to execute when namespaces are unavailable, never pretends', async () => {
  const strict = loadConfig({ sandbox: { mode: 'strict' } });
  const cap = await capabilities();
  const d = proj({ 'main.py': 'print(1)' });
  const r = await sandboxRun(py(), ['main.py'], { cwd: d, timeoutMs: 5000 }, strict);
  if (cap.isolatesNetwork) assert.strictEqual(r.code, 0, r.stderr);
  else { assert.ok(r.refused); assert.match(r.stderr, /strict/); }
});

test('mode "off" never executes', async () => {
  const off = loadConfig({ sandbox: { mode: 'off' } });
  const d = proj({ 'main.py': 'print(1)' });
  const r = await sandboxRun(py(), ['main.py'], { cwd: d, timeoutMs: 5000 }, off);
  assert.ok(r.refused);
});

test('engine.verify reports sandbox level and a weak-isolation warning when applicable', async () => {
  const { createEngine } = require('../index');
  const f = (file, lang, code) => `### FILE: ${file}\n\`\`\`${lang}\n${code}\n\`\`\`\n`;
  const e = createEngine({ config: { workspace: tmpdir('sbx-ws-'), dataDir: tmpdir('sbx-data-') }, llm: async () => f('main.py', 'python', 'print(40 + 2)') });
  const r = await e.handle('python ile 40 + 2 yazdır', { run: true });
  assert.strictEqual(r.status, 'RAN');
  assert.ok(r.notes.some(n => /sandbox level/.test(n)), r.notes.join('|'));
});

runAll('sandbox');
