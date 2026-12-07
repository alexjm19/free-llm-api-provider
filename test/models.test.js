'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../src/models');

test('getApiModelId quita el prefijo zai/ que la API no espera', () => {
  assert.equal(models.getApiModelId('zai', 'zai/glm-5'), 'glm-5');
  assert.equal(models.getApiModelId('zai', 'glm-4.5'), 'glm-4.5');
  assert.equal(models.getApiModelId('groq', 'qwen/qwen3-32b'), 'qwen/qwen3-32b');
  assert.equal(models.getApiModelId('cloudflare', '@cf/openai/gpt-oss-120b'), '@cf/openai/gpt-oss-120b');
});

test('resolveProviderUrl sustituye {account_id}', () => {
  const previous = process.env.CLOUDFLARE_ACCOUNT_ID;
  process.env.CLOUDFLARE_ACCOUNT_ID = 'abc123';
  try {
    assert.equal(
      models.resolveProviderUrl('https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1'),
      'https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1',
    );
    assert.equal(models.resolveProviderUrl('https://example.com/v1'), 'https://example.com/v1');
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    assert.match(
      models.resolveProviderUrl('https://x/{account_id}/y'),
      /\{account_id\}/,
    );
  } finally {
    if (previous === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = previous;
  }
});

test('getTierAlias reconoce los alias y nada más', () => {
  assert.equal(models.getTierAlias('tier-splus'), 'S+');
  assert.equal(models.getTierAlias('TIER-B'), 'B');
  assert.equal(models.getTierAlias('gpt-4o'), null);
  assert.equal(models.getTierAlias(undefined), null);
});

test('sortModelsForTier pone el tier pedido primero, luego mejores y peores', () => {
  const groq = models.getModelsByProvider('groq');
  const ordered = models.sortModelsForTier(groq, 'A');
  const tiers = ordered.map(m => m[2]);
  assert.equal(tiers[0], 'A');
  // Better tiers (A+) come before worse ones (A-)
  assert.ok(tiers.indexOf('A+') < tiers.indexOf('A-'));
  assert.ok(tiers.indexOf('S') < tiers.indexOf('B'));
});

test('sortModelsByBest ordena de S+ hacia abajo', () => {
  const groq = models.getModelsByProvider('groq');
  const ordered = models.sortModelsByBest(groq);
  assert.equal(ordered[0][2], 'S');
  const ranks = ordered.map(m => ['S+', 'S', 'A+', 'A', 'A-', 'B+', 'B', 'C'].indexOf(m[2]));
  for (let i = 1; i < ranks.length; i++) assert.ok(ranks[i - 1] <= ranks[i]);
});

test('getProviderAvailability excluye proveedores no utilizables', () => {
  assert.equal(models.getProviderAvailability('replicate').usable, false);
  assert.equal(models.getProviderAvailability('rovo').usable, false); // CLI-only
  assert.equal(models.getProviderAvailability('groq').usable, true);

  const previous = process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  try {
    assert.equal(models.getProviderAvailability('cloudflare').usable, false);
    process.env.CLOUDFLARE_ACCOUNT_ID = 'abc';
    assert.equal(models.getProviderAvailability('cloudflare').usable, true);
  } finally {
    if (previous === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = previous;
  }
});
