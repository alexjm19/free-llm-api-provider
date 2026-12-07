'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Redirect the config file to a throwaway HOME before loading config.js
// (CONFIG_PATH is computed at require time).
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'flap-config-test-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
delete process.env.FLAP_API_KEY;
delete process.env.FLAP_PORT;
delete process.env.FLAP_HOST;

const config = require('../src/config');

test.after(() => {
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

test('saveConfig no fusiona con el fichero: permite borrar claves', () => {
  let cfg = config.loadConfig();
  config.addApiKey(cfg, 'nvidia', 'nv-1');
  config.saveConfig(cfg);

  cfg = config.loadConfig();
  assert.equal(cfg.apiKeys.nvidia, 'nv-1');
  config.removeApiKey(cfg, 'nvidia');
  config.saveConfig(cfg);

  cfg = config.loadConfig();
  assert.equal(cfg.apiKeys.nvidia, undefined);
});

test('setApiKey reemplaza una clave existente (el asistente no debe añadir)', () => {
  const cfg = config.loadConfig();
  config.setApiKey(cfg, 'groq', 'old');
  config.setApiKey(cfg, 'groq', 'new');
  assert.equal(cfg.apiKeys.groq, 'new');
});

test('setApiKey reemplaza también un array de claves', () => {
  const cfg = config.loadConfig();
  cfg.apiKeys.cerebras = ['a', 'b'];
  config.setApiKey(cfg, 'cerebras', 'c');
  assert.equal(cfg.apiKeys.cerebras, 'c');
});

test('addApiKey añade otra clave sin perder la anterior', () => {
  const cfg = config.loadConfig();
  cfg.apiKeys.sambanova = undefined;
  config.addApiKey(cfg, 'sambanova', 'k1');
  config.addApiKey(cfg, 'sambanova', 'k2');
  assert.deepEqual(cfg.apiKeys.sambanova, ['k1', 'k2']);
});

test('getProxySettings usa los valores por defecto', () => {
  const cfg = config.loadConfig();
  delete cfg.proxy;
  assert.deepEqual(config.getProxySettings(cfg), {
    apiKey: 'sk-free-llm-api-provider',
    port: 4000,
    host: '127.0.0.1',
  });
});

test('getProxySettings respeta la sección proxy del config', () => {
  const cfg = config.loadConfig();
  cfg.proxy = { apiKey: 'sk-custom', port: 4123, host: '0.0.0.0' };
  assert.deepEqual(config.getProxySettings(cfg), {
    apiKey: 'sk-custom',
    port: 4123,
    host: '0.0.0.0',
  });
});

test('getProxySettings: las variables de entorno tienen prioridad', () => {
  const cfg = config.loadConfig();
  cfg.proxy = { apiKey: 'sk-custom', port: 4123, host: '127.0.0.1' };
  process.env.FLAP_API_KEY = 'sk-env';
  process.env.FLAP_PORT = '4999';
  process.env.FLAP_HOST = '192.168.1.5';
  try {
    assert.deepEqual(config.getProxySettings(cfg), {
      apiKey: 'sk-env',
      port: 4999,
      host: '192.168.1.5',
    });
  } finally {
    delete process.env.FLAP_API_KEY;
    delete process.env.FLAP_PORT;
    delete process.env.FLAP_HOST;
  }
});

test('normalizeSettingsSection conserva claves desconocidas', () => {
  const normalized = config.normalizeConfigShape({
    settings: { theme: 'dark', futureOption: 42 },
  });
  assert.equal(normalized.settings.futureOption, 42);
  assert.equal(normalized.settings.theme, 'dark');
});

test('normalizeConfigShape descarta una sección proxy inválida', () => {
  const normalized = config.normalizeConfigShape({
    proxy: { apiKey: '', port: 99999, host: '  ' },
  });
  assert.deepEqual(normalized.proxy, {});
});
