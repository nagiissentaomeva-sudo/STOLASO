#!/usr/bin/env node
'use strict';
const readline = require('readline');
const { createEngine } = require('./engine');
const { format } = require('./report');

const HELP = `STOLASO Code Engine
  <doğal dil istek>            kod üretir / pasted kodu veya dosyayı düzeltir
  /project <istek>             çok dosyalı proje
  /bedrock <istek>             Minecraft Bedrock Script API eklentisi
  /fix <dosya> [hata metni]    dosyadaki hataları bul ve düzelt
  /bedrock-index <klasör>      <klasör>/node_modules/@minecraft/* tip tanımlarını indeksle
  /run on|off                  üretilen kodu bu cihazda çalıştır (varsayılan: kapalı)
  /test on|off                 otomatik test üret ve çalıştır (python/javascript)
  /lang <dil|auto>             dili sabitle (python javascript html css cpp java csharp web bedrock)
  /help  /exit
Tek seferlik: node src/cli.js "istek" [--lang python] [--run] [--test] [--stream]`;

function parseArgs(argv) {
  const o = { flags: {}, text: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lang') o.flags.language = argv[++i];
    else if (a === '--run') o.flags.run = true;
    else if (a === '--test') o.flags.tests = true;
    else if (a === '--stream') o.flags.stream = true;
    else if (a === '--help' || a === '-h') o.flags.help = true;
    else o.text.push(a);
  }
  return o;
}

async function main() {
  const { flags, text } = parseArgs(process.argv.slice(2));
  if (flags.help) return console.log(HELP);
  const engine = createEngine({ onProgress: m => process.stderr.write(`· ${m}\n`) });
  const state = { run: flags.run || false, tests: flags.tests || false, language: flags.language || null };
  const onToken = flags.stream ? t => process.stderr.write(t) : undefined;

  const exec = async line => {
    line = line.trim();
    if (!line) return;
    const [cmd, ...restArr] = line.split(/\s+/);
    const rest = line.slice(cmd.length).trim();
    const base = { run: state.run, tests: state.tests, onToken };
    let res;
    if (cmd === '/help') return console.log(HELP);
    if (cmd === '/run') { state.run = rest === 'on'; return console.log(`run: ${state.run ? 'ON (kod bu cihazda çalıştırılır)' : 'off'}`); }
    if (cmd === '/test') { state.tests = rest === 'on'; if (state.tests) state.run = true; return console.log(`test: ${state.tests ? 'ON (testler bu cihazda çalıştırılır)' : 'off'}`); }
    if (cmd === '/lang') { state.language = rest === 'auto' ? null : rest; return console.log(`lang: ${state.language || 'auto'}`); }
    if (cmd === '/bedrock-index') {
      const r = engine.indexBedrock(rest || '.');
      return console.log(r.map(x => `${x.module} v${x.version}: ${x.classes} sınıf indekslendi`).join('\n'));
    }
    if (cmd === '/project') res = await engine.project({ ...base, request: rest, language: state.language && state.language !== 'bedrock' ? state.language : (require('./intent').detectIntent(rest).language || 'web'), replyLang: require('./intent').detectIntent(rest).replyLang });
    else if (cmd === '/bedrock') res = await engine.bedrock({ ...base, request: rest, replyLang: require('./intent').detectIntent(rest).replyLang });
    else if (cmd === '/fix') res = await engine.handle(`${restArr[0] || ''} ${restArr.slice(1).join(' ') || 'hatayı düzelt'}`, { ...base, language: state.language });
    else res = await engine.handle(line, { ...base, language: state.language });
    console.log('\n' + format(res, res.replyLang || 'tr'));
  };

  if (text.length) {
    try { await exec(text.join(' ')); } catch (e) { console.error('Hata:', e.message); process.exitCode = 1; }
    engine.close();
    return;
  }
  console.log(HELP + '\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'stolaso> ' });
  rl.prompt();
  rl.on('line', async line => {
    rl.pause();
    if (/^\/exit$/.test(line.trim())) { engine.close(); return rl.close(); }
    try { await exec(line); } catch (e) { console.error('Hata:', e.message); }
    rl.resume(); rl.prompt();
  });
  rl.on('close', () => { engine.close(); process.exit(0); });
}
main();
