'use strict';
/** Small cross-platform helpers (Linux, Android/Termux, Windows, macOS). */
const isWin = process.platform === 'win32';
const isAndroid = process.platform === 'android' || !!process.env.TERMUX_VERSION || /com\.termux/.test(process.env.PREFIX || '');

const pythonCandidates = () => (isWin ? ['python', 'py', 'python3'] : ['python3', 'python']);
const exeSuffix = isWin ? '.exe' : '';
const llamaBinary = () => process.env.STOLASO_LLAMA_BIN || (isWin ? 'llama-server.exe' : 'llama-server');
const describe = () => (isAndroid ? 'android/termux' : process.platform) + ' ' + process.arch;

module.exports = { isWin, isAndroid, pythonCandidates, exeSuffix, llamaBinary, describe };
