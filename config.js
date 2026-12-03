'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { deepMerge } = require('./util');

function defaults() {
  return {
    server: {
      url: process.env.STOLASO_SERVER_URL || '',          // set this to reuse an already running llama-server
      host: '127.0.0.1',
      port: Number(process.env.STOLASO_PORT) || 8080,
      binary: process.env.STOLASO_LLAMA_BIN || 'llama-server',
      modelPath: process.env.STOLASO_MODEL || '',          // path of your EXISTING Qwen Coder .gguf
      ctx: 4096,
      threads: Math.max(2, Math.min(os.cpus().length, 8)),
      autoStart: true,
      extraArgs: [],
      startupTimeoutMs: 240000
    },
    generation: { temperature: 0.2, topP: 0.9, maxTokens: 2048, timeoutMs: 900000 },
    workspace: path.resolve(process.cwd(), 'stolaso-workspace'),
    dataDir: path.resolve(process.cwd(), 'stolaso-data'),
    maxFixAttempts: 3,
    maxContinuations: 3,
    maxProjectFiles: 12,
    run: { enabled: false, timeoutMs: 15000, stdin: '' },
    tests: { enabled: false },
    csharp: { targetFramework: 'net8.0' },
    bedrock: {
      minEngineVersion: [1, 21, 50],
      // used ONLY when no API index exists; adjust to your game version or run /bedrock-index
      fallbackModuleVersions: { '@minecraft/server': '1.14.0', '@minecraft/server-ui': '1.3.0' },
      digestChars: 3000
    }
  };
}

function loadConfig(overrides) {
  const cfg = defaults();
  const file = path.resolve(process.cwd(), process.env.STOLASO_CONFIG || 'stolaso.config.json');
  if (fs.existsSync(file)) deepMerge(cfg, JSON.parse(fs.readFileSync(file, 'utf8')));
  deepMerge(cfg, overrides || {});
  return cfg;
}

module.exports = { loadConfig, defaults };
