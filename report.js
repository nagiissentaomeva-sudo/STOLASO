'use strict';
const LABELS = {
  tr: {
    TESTED: '✅ Testler geçti (bu cihazda gerçekten çalıştırıldı)',
    RAN: '🟢 Çalıştırıldı ve hatasız bitti (otomatik test yok)',
    COMPILED: '🟡 Derlendi ama ÇALIŞTIRILMADI',
    SYNTAX_OK: '🟡 Sadece sözdizimi/yapı + API denetimi yapıldı, ÇALIŞTIRILMADI',
    UNVERIFIED: '⚠️ DOĞRULANMADI: bu dil için araç bulunamadı',
    FAILED: '❌ Hatalar giderilemedi, kod ÇALIŞIYOR DİYEMEM'
  },
  en: {
    TESTED: '✅ Tests passed (really executed on this device)',
    RAN: '🟢 Executed and exited cleanly (no automatic tests)',
    COMPILED: '🟡 Compiled but NOT executed',
    SYNTAX_OK: '🟡 Only syntax/structure + API check done, NOT executed',
    UNVERIFIED: '⚠️ UNVERIFIED: no tool available for this language',
    FAILED: '❌ Errors could not be fixed; do not assume this code works'
  }
};
const label = (status, lang) => (LABELS[lang] || LABELS.en)[status];

function format(r, lang = 'tr', { showCode = true } = {}) {
  const tr = lang === 'tr';
  const out = [];
  if (r.needs) return r.message;
  out.push(`${label(r.status, lang)}`);
  out.push(`${tr ? 'Klasör' : 'Folder'}: ${r.dir}`);
  out.push(`${tr ? 'Dosyalar' : 'Files'}: ${r.files.map(f => f.path).join(', ')}`);
  if (r.attempts) out.push(`${tr ? 'Otomatik düzeltme denemesi' : 'Auto-fix attempts'}: ${r.attempts}`);
  if (r.errors && r.errors.length) {
    out.push(tr ? '\nKalan hatalar:' : '\nRemaining errors:');
    r.errors.slice(0, 6).forEach(e => out.push(`- ${e.file ? '[' + e.file + '] ' : ''}${String(e.text).split('\n').slice(0, 4).join(' / ')}`));
  }
  if (r.warnings && r.warnings.length) { out.push(tr ? '\nUyarılar:' : '\nWarnings:'); r.warnings.slice(0, 8).forEach(w => out.push('- ' + w)); }
  if (r.notes && r.notes.length) { out.push(tr ? '\nNotlar:' : '\nNotes:'); r.notes.forEach(n => out.push('- ' + n)); }
  if (r.runOutput) out.push(`\n${tr ? 'Çalıştırma çıktısı' : 'Run output'}:\n${r.runOutput}`);
  if (showCode && r.files.length === 1 && r.files[0].content.split('\n').length <= 150) out.push(`\n--- ${r.files[0].path} ---\n${r.files[0].content}`);
  return out.join('\n');
}

module.exports = { label, format };
