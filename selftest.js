'use strict';
/* End-to-end self test. Uses scripted "models" (no real LLM needed) to prove that the pipeline
 * parses, verifies, catches hallucinated APIs, fixes, continues truncated output and reports honestly. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createEngine } = require('../index');
const { have } = require('../src/util');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stolaso-test-'));
const cfg = () => ({ workspace: path.join(tmp, 'ws'), dataDir: path.join(tmp, 'data'), maxFixAttempts: 3 });
const f = (file, lang, code) => `### FILE: ${file}\n\`\`\`${lang}\n${code}\n\`\`\`\n`;

function scripted(list, seen = []) {
  let i = 0;
  return async messages => { seen.push(messages); if (i >= list.length) throw new Error('script exhausted'); const x = list[i++]; return typeof x === 'function' ? x(messages) : x; };
}
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('python: hallucinated stdlib attribute is caught, fixed and really executed', async () => {
  const e = createEngine({ config: cfg(), llm: scripted([
    f('main.py', 'python', 'import math\nprint(math.prime_check(17))'),
    f('main.py', 'python', 'def is_prime(n):\n    if n < 2:\n        return False\n    return all(n % i for i in range(2, int(n ** 0.5) + 1))\n\nif __name__ == "__main__":\n    print(is_prime(17))')
  ]) });
  const r = await e.handle('Python ile asal sayı kontrol eden program yaz', { run: true });
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(r.status, 'RAN');
  assert.match(r.runOutput, /True/);
});

test('without --run the result is never labelled as executed', async () => {
  const e = createEngine({ config: cfg(), llm: scripted([f('main.py', 'python', 'print("hi")')]) });
  const r = await e.handle('python ile merhaba yaz');
  assert.strictEqual(r.status, 'SYNTAX_OK');
  assert.match(r.label, /ÇALIŞTIRILMADI/);
});

test('truncated output is continued automatically', async () => {
  const e = createEngine({ config: cfg(), llm: scripted([
    { text: '### FILE: main.py\n```python\nprint("a")\n', truncated: true },
    { text: 'print("b")\n```', truncated: false }
  ]) });
  const r = await e.handle('python ile iki satır yazdır');
  assert.strictEqual(r.files[0].content, 'print("a")\nprint("b")\n');
  assert.strictEqual(r.attempts, 0);
});

test('placeholders (TODO) are rejected and rewritten', async () => {
  const e = createEngine({ config: cfg(), llm: scripted([
    f('main.py', 'python', 'def f():\n    # TODO implement\n    pass\nf()'),
    f('main.py', 'python', 'def f():\n    return 1\nprint(f())')
  ]) });
  const r = await e.handle('python ile fonksiyon yaz');
  assert.strictEqual(r.attempts, 1);
  assert.ok(!/TODO/.test(r.files[0].content));
});

test('javascript: invented fs method is caught', async () => {
  const e = createEngine({ config: cfg(), llm: scripted([
    f('main.js', 'javascript', "const fs = require('fs');\nfs.readFileAsync('x.txt');"),
    f('main.js', 'javascript', "const fs = require('fs');\nconsole.log(typeof fs.readFileSync);")
  ]) });
  const r = await e.handle('JavaScript ile dosya okuyan kod yaz', { run: true });
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(r.status, 'RAN');
  assert.match(r.runOutput, /function/);
});

test('html: unclosed tag and missing referenced file are detected', async () => {
  const bad = '<!DOCTYPE html>\n<html><body><div><p>hi</body></html>';
  const good = '<!DOCTYPE html>\n<html><head><title>t</title><style>body{color:red;}</style></head><body><div><p>hi</p></div><script>console.log(1)</script></body></html>';
  const e = createEngine({ config: cfg(), llm: scripted([f('index.html', 'html', bad), f('index.html', 'html', good)]) });
  const r = await e.handle('basit bir html sayfa yap');
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(r.status, 'SYNTAX_OK');
  assert.ok(r.notes.some(n => /NOT rendered/.test(n)));
});

test('tests: wrong test is corrected, final status TESTED', async () => {
  const code = 'def add(a, b):\n    return a + b\n\nif __name__ == "__main__":\n    print(add(2, 3))';
  const badTest = 'import unittest\nfrom main import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 6)\n\nif __name__ == "__main__":\n    unittest.main()';
  const goodTest = badTest.replace('6)', '5)');
  const e = createEngine({ config: cfg(), llm: scripted([
    f('main.py', 'python', code), f('test_main.py', 'python', badTest),
    f('main.py', 'python', code) + f('test_main.py', 'python', goodTest)
  ]) });
  const r = await e.handle('python ile toplama fonksiyonu yaz', { tests: true });
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(r.status, 'TESTED');
});

test('multi-file project (plan -> files -> verify -> run)', async () => {
  const plan = JSON.stringify({ name: 'calc', files: [
    { path: 'utils.js', purpose: 'math helpers', interface: 'add(a,b)' },
    { path: 'main.js', purpose: 'entry', interface: '' }], run: 'node main.js' });
  const e = createEngine({ config: cfg(), llm: scripted([
    plan,
    f('utils.js', 'javascript', 'function add(a, b) { return a + b; }\nmodule.exports = { add };'),
    f('main.js', 'javascript', "const { add } = require('./utils');\nconsole.log(add(2, 3));")
  ]) });
  const r = await e.handle('Node.js ile çok dosyalı proje yap: toplama ayrı dosyada', { run: true });
  assert.strictEqual(r.task, 'project');
  assert.strictEqual(r.status, 'RAN');
  assert.strictEqual(r.runOutput.trim(), '5');
  assert.deepStrictEqual(r.files.map(x => x.path).sort(), ['main.js', 'utils.js']);
});

test('unsafe plan paths never leave the workspace', async () => {
  const evil = JSON.stringify({ name: 'x', files: [{ path: '../evil.js', purpose: 'x' }] });
  const e = createEngine({ config: cfg(), llm: scripted([evil, evil]) });
  const r = await e.handle('node.js ile proje yap');
  assert.strictEqual(r.status, 'FAILED');
  assert.ok(!fs.existsSync(path.join(tmp, 'evil.js')));
});

test('fix: existing file path in the message is read and repaired', async () => {
  const file = path.join(tmp, 'buggy.py');
  fs.writeFileSync(file, 'def f(x)\n    return x\nprint(f(1))\n');
  const seen = [];
  const e = createEngine({ config: cfg(), llm: scripted([f('buggy.py', 'python', 'def f(x):\n    return x\nprint(f(1))')], seen) });
  const r = await e.handle(`${file} dosyasındaki hatayı düzelt`, { run: true });
  assert.strictEqual(r.task, 'fix');
  assert.strictEqual(r.status, 'RAN');
  assert.match(seen[0][1].content, /def f\(x\)\n/);
});

test('bedrock: API index grounds the prompt and rejects invented members', async () => {
  const dir = path.join(tmp, 'mcapi', 'node_modules', '@minecraft', 'server');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@minecraft/server', version: '1.15.0', types: 'index.d.ts' }));
  fs.writeFileSync(path.join(dir, 'index.d.ts'), `
/** Docs with braces { like this } */
export class World {
    private constructor();
    readonly 'afterEvents': WorldAfterEvents;
    getAllPlayers(): Player[];
    sendMessage(message: string): void;
}
export class WorldAfterEvents {
    private constructor();
    readonly 'playerSpawn': PlayerSpawnAfterEventSignal;
    readonly 'entityDie': EntityDieAfterEventSignal;
}
export class PlayerSpawnAfterEventSignal {
    private constructor();
    subscribe(callback: (arg0: PlayerSpawnAfterEvent) => void): (arg0: PlayerSpawnAfterEvent) => void;
}
export class EntityDieAfterEventSignal { private constructor(); subscribe(callback: (arg0: number) => void): void; }
export class PlayerSpawnAfterEvent { readonly 'initialSpawn': boolean; readonly 'player': Player; }
export class Player { readonly 'name': string; sendMessage(message: string): void; }
export class System {
    private constructor();
    run(callback: () => void): number;
    runInterval(callback: () => void, tickInterval?: number): number;
    runTimeout(callback: () => void, tickDelay?: number): number;
}
export const world: World;
export const system: System;
`);
  const seen = [];
  const bad = 'import { world, system, Nope } from "@minecraft/server";\nworld.afterEvents.playerJoined.subscribe(ev => {});\nsetTimeout(() => {}, 10);';
  const good = 'import { world, system } from "@minecraft/server";\nworld.afterEvents.playerSpawn.subscribe((ev) => {\n  if (ev.initialSpawn) {\n    ev.player.sendMessage("Hoş geldin!");\n  }\n});\nsystem.runInterval(() => {}, 20);';
  const e = createEngine({ config: cfg(), llm: scripted([f('scripts/main.js', 'javascript', bad), f('scripts/main.js', 'javascript', good)], seen) });
  const idx = e.indexBedrock(path.join(tmp, 'mcapi'));
  assert.strictEqual(idx[0].version, '1.15.0');
  const r = await e.handle('Minecraft Bedrock eklentisi: oyuncu doğduğunda mesaj gönder');
  assert.match(seen[0][0].content, /API REFERENCE/);
  assert.match(seen[0][0].content, /playerSpawn/);
  assert.match(seen[1][1].content, /playerJoined|Nope|setTimeout/);
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(r.status, 'SYNTAX_OK');
  assert.ok(r.notes.some(n => /in-game|Minecraft/i.test(n)));
  const manifest = JSON.parse(r.files.find(x => x.path === 'manifest.json').content);
  assert.deepStrictEqual(manifest.dependencies, [{ module_name: '@minecraft/server', version: '1.15.0' }]);
  assert.notStrictEqual(manifest.header.uuid, manifest.modules[0].uuid);
});

test('llama-server HTTP adapter (OpenAI-compatible) incl. continuation', async () => {
  let n = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.end('{"status":"ok"}'); return; }
    let body = ''; req.on('data', d => body += d);
    req.on('end', () => {
      const reply = n++ === 0
        ? { choices: [{ message: { content: '### FILE: main.py\n```python\nprint(1)\n' }, finish_reason: 'length' }] }
        : { choices: [{ message: { content: 'print(2)\n```' }, finish_reason: 'stop' }] };
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(reply));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const e = createEngine({ config: { ...cfg(), server: { url } } });
  const r = await e.handle('python ile iki sayı yazdır');
  server.close(); e.close();
  assert.strictEqual(r.files[0].content, 'print(1)\nprint(2)\n');
});

test('c++: compile error is fixed and binary executed', async () => {
  if (!(await have('g++')) && !(await have('clang++'))) return 'skipped (no C++ compiler)';
  const bad = '#include <iostream>\n#include <vector>\nint main() {\n  std::vector<int> v;\n  v.push(1);\n  std::cout << v.size() << std::endl;\n}';
  const good = '#include <iostream>\n#include <vector>\nint main() {\n  std::vector<int> v;\n  v.push_back(1);\n  std::cout << v.size() << std::endl;\n  return 0;\n}';
  const e = createEngine({ config: cfg(), llm: scripted([f('main.cpp', 'cpp', bad), f('main.cpp', 'cpp', good)]) });
  const r = await e.handle('C++ ile vector kullanan program yaz', { run: true });
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(r.status, 'RAN');
  assert.strictEqual(r.runOutput.trim(), '1');
});

test('java / c#: without a toolchain the result is UNVERIFIED, never "works"', async () => {
  const hasJava = await have('javac');
  const hasCs = (await have('dotnet')) || (await have('mcs'));
  if (hasJava && hasCs) return 'skipped (toolchains present)';
  if (!hasJava) {
    const e = createEngine({ config: cfg(), llm: scripted([f('Main.java', 'java', 'public class Main { public static void main(String[] a) { System.out.println(1); } }')]) });
    const r = await e.handle('Java ile 1 yazdır');
    assert.strictEqual(r.status, 'UNVERIFIED');
    assert.match(r.label, /DOĞRULANMADI/);
  }
  if (!hasCs) {
    const e = createEngine({ config: cfg(), llm: scripted([f('Program.cs', 'csharp', 'class Program { static void Main() { System.Console.WriteLine(1); } }')]) });
    const r = await e.handle('C# ile 1 yazdır');
    assert.strictEqual(r.status, 'UNVERIFIED');
  }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { const skip = await fn(); console.log(skip ? `SKIP  ${name} -> ${skip}` : `PASS  ${name}`); }
    catch (err) { failed++; console.log(`FAIL  ${name}\n      ${err.stack.split('\n').slice(0, 4).join('\n      ')}`); }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} test(s) failed` : '\nall tests passed');
  process.exit(failed ? 1 : 0);
})();
