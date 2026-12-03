'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const tmpdir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
async function runAll(title, cleanup) {
  console.log(`# ${title}`);
  let failed = 0;
  for (const [name, fn] of tests) {
    try { const skip = await fn(); console.log(skip ? `SKIP  ${name} -> ${skip}` : `PASS  ${name}`); }
    catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack).split('\n').slice(0, 5).join('\n      ')}`); }
  }
  if (cleanup) try { await cleanup(); } catch (_) {}
  console.log(failed ? `\n${failed} test(s) failed` : '\nall tests passed');
  process.exit(failed ? 1 : 0);
}
module.exports = { test, runAll, tmpdir };
