# STOLASO Code Engine

Tamamen yerel çalışan kod üretim motoru: **Termux + Node.js + mevcut Qwen Coder GGUF**. Sıfır npm bağımlılığı, bulut API yok, yeni model indirmez.

## Kurulum (Termux)
```
pkg install nodejs python clang openjdk-17 llama-cpp
export STOLASO_MODEL=/yol/qwen-coder.gguf     # MEVCUT modelin
node src/cli.js
```
`llama-server` yoksa (`pkg install llama-cpp` bulamazsa) llama.cpp'yi derle ya da `STOLASO_LLAMA_BIN` ile yolunu ver.
Zaten çalışan bir sunucu varsa: `export STOLASO_SERVER_URL=http://127.0.0.1:8080`.
Ayarlar: `stolaso.config.json` (bkz. `src/config.js`). 4096 ctx küçük projeler için dar kalır; `server.ctx` değerini 8192'ye çıkar.

## Kullanım
```
node src/cli.js "Python ile asal sayıları bulan program yaz" --run
node src/cli.js "HTML CSS JS ile yapılacaklar listesi sitesi"
node src/cli.js "main.py dosyasındaki hatayı düzelt" --run
node src/cli.js            # etkileşimli: /project /bedrock /fix /run /test /lang /bedrock-index
```
`--run` ve `--test` kodu **bu cihazda çalıştırır** (sandbox yok, sadece zaman aşımı var). Kapalıyken sonuç en fazla "sözdizimi/derleme denetimi yapıldı, çalıştırılmadı" olarak etiketlenir.

## Minecraft Bedrock
Model API'yi ezberden yazmaz. Bir kez gerçek tip tanımlarını indeksle:
```
npm install @minecraft/server @minecraft/server-ui --prefix ~/mcapi
stolaso> /bedrock-index ~/mcapi
stolaso> /bedrock oyuncu doğduğunda mesaj gönderen eklenti
```
Prompt'a ilgili API özeti girer; çıktı indekse karşı doğrulanır (olmayan import/olay/metot, setTimeout, require vb. reddedilir). `manifest.json` motor tarafından üretilir. Eklenti oyunda çalıştırılamadığı için durum en fazla `SYNTAX_OK` olur: **oyunda test etmek sana kalır.**

## Mevcut Node projene entegrasyon
```js
const { createEngine } = require('./stolaso-code');
const engine = createEngine({
  config: { workspace: './out' },
  // İSTEĞE BAĞLI: modelin zaten projende yüklüyse onu kullan (llama-server gerekmez)
  llm: async (messages, opts) => myQwen.chat(messages, opts), // string veya {text, truncated}
  onProgress: m => console.log(m)
});
const r = await engine.handle('Java ile hesap makinesi yaz', { run: true });
console.log(r.status, r.dir, r.files.map(f => f.path));
```
Durumlar: `TESTED > RAN > COMPILED > SYNTAX_OK > UNVERIFIED > FAILED`.

## Test
`npm test` (sahte/scripted model ile tüm hattı sınar; gerçek LLM gerekmez).
