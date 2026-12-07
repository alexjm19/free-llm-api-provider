'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The health checker reads API keys from config.js (which resolves the config
// path at require time), so isolate HOME before loading anything.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'flap-health-test-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
for (const key of Object.keys(process.env)) {
  if (/_API_KEY$|_TOKEN$|^HF_TOKEN$/.test(key)) delete process.env[key];
}

const health = require('../src/health-checker');

// Stub the only network call: providers answer instantly.
// A key containing "bad" gets a 401; everything else gets a 200.
const realFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const auth = options.headers?.Authorization || options.headers?.authorization || '';
  const status = auth.includes('bad') ? 401 : 200;
  return new Response('{}', { status, headers: { 'content-type': 'application/json' } });
};

test.after(() => {
  global.fetch = realFetch;
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

test('un 401 (auth_error) puntúa 0 y no se considera sano', async () => {
  await health.runHealthCheck({ apiKeys: { nvidia: 'bad-key' }, providers: {} });
  const provider = health.getHealthyProviders().find(p => p.key === 'nvidia');
  assert.ok(provider, 'nvidia no aparece en getHealthyProviders');
  assert.equal(provider.status, 'auth_error');
  assert.equal(provider.score, 0);
  assert.equal(health.isProviderHealthy('nvidia'), false);
});

test('cada clave del proveedor tiene su propio estado de salud', async () => {
  await health.runHealthCheck({ apiKeys: { cerebras: ['bad-key', 'good-key'] }, providers: {} });

  const state = health.getHealthState().cerebras;
  assert.ok(state, 'no hay estado para cerebras');
  assert.equal(state.keys.length, 2, 'las dos claves deben tener estados separados');
  assert.equal(state.keys[0].apiKey, 'cerebras#0');
  assert.equal(state.keys[0].status, 'auth_error');
  assert.equal(state.keys[0].score, 0);
  assert.equal(state.keys[1].apiKey, 'cerebras#1');
  assert.equal(state.keys[1].status, 'up');

  // Provider score comes from its best key.
  const provider = health.getHealthyProviders().find(p => p.key === 'cerebras');
  assert.ok(provider.score > 30);
});
