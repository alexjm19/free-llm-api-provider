'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');

// ---------------------------------------------------------------------------
// Fake HOME with two providers, before config.js/proxy.js are loaded
// ---------------------------------------------------------------------------
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'flap-proxy-test-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
for (const key of Object.keys(process.env)) {
  if (/_API_KEY$|_TOKEN$|^HF_TOKEN$/.test(key)) delete process.env[key];
}
delete process.env.FLAP_API_KEY;
delete process.env.FLAP_PORT;
delete process.env.FLAP_HOST;
delete process.env.FLAP_CORS_ORIGIN;
delete process.env.CLOUDFLARE_ACCOUNT_ID;
process.env.GROQ_API_KEY = 'mock-groq';
process.env.CEREBRAS_API_KEY = 'mock-cerebras';

const models = require('../src/models');
const proxy = require('../src/proxy');
const pkg = require('../package.json');

const PROXY_KEY = 'sk-free-llm-api-provider';
const CATALOG_TIERS = ['S+', 'S', 'A+', 'A', 'A-', 'B+', 'B', 'C'];

// ---------------------------------------------------------------------------
// Mock upstream
// ---------------------------------------------------------------------------
let upstreamLog = [];
let mode = {};
const seen404 = new Set();

const upstream = http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    const who = req.url.split('/')[1];
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"mock: invalid json"}}');
      return;
    }
    upstreamLog.push({ who, body });

    const current = mode[who] || 'ok';

    if (current === '400') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"bad request: invalid tools schema"}}');
      return;
    }
    if (current === '401') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"invalid api key"}}');
      return;
    }
    if (current === '404-once' && !seen404.has(who)) {
      seen404.add(who);
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"model not found"}}');
      return;
    }
    if (current === 'stream-tools') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: 'x', object: 'chat.completion.chunk', model: body.model };
      const ev = obj => `data: ${JSON.stringify(obj)}\n\n`;
      res.write(ev({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: null } }] }));
      res.write(ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '' } }] } }] }));
      res.write(ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"a.txt"}' } }] } }] }));
      res.write(ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
      res.end('data: [DONE]\n\n');
      return;
    }
    if (current === 'stream-split') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const full = `data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: { content: 'Hola señor ñandú' } }] })}\n\ndata: [DONE]\n\n`;
      const buf = Buffer.from(full, 'utf8');
      const cut1 = buf.indexOf(Buffer.from('choices')) + 3;
      const cut2 = buf.indexOf(Buffer.from('ñandú', 'utf8')) + 1; // inside a 2-byte char
      res.write(buf.subarray(0, cut1));
      setTimeout(() => {
        res.write(buf.subarray(cut1, cut2));
        setTimeout(() => res.end(buf.subarray(cut2)), 20);
      }, 20);
      return;
    }
    if (current === 'stream-die') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `PARTIAL-FROM-${who}` } }] })}\n\n`);
      setTimeout(() => res.destroy(), 30);
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `OK-FROM-${who}` } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'x',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: `OK-FROM-${who}` }, finish_reason: 'stop' }],
    }));
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
let proxyPort;
let proxyServer;

function callChat(body, { auth = PROXY_KEY, apiKeyHeader = null, origin = null } = {}) {
  const payload = JSON.stringify(body);
  const headers = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  };
  if (auth !== null) headers.authorization = `Bearer ${auth}`;
  if (apiKeyHeader) headers['x-api-key'] = apiKeyHeader;
  if (origin) headers.origin = origin;

  return new Promise(resolve => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', err => resolve({ status: 'ERR', headers: {}, body: err.message }));
    req.end(payload);
  });
}

function getJson(pathname) {
  return new Promise(resolve => {
    http.get({ host: '127.0.0.1', port: proxyPort, path: pathname }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, json, body: data });
      });
    }).on('error', () => resolve({ status: 'ERR', json: null, body: '' }));
  });
}

const lastUpstream = () => upstreamLog[upstreamLog.length - 1];

test.before(async () => {
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  models.sources.groq.url = `http://127.0.0.1:${upstreamPort}/groq/v1/chat/completions`;
  models.sources.cerebras.url = `http://127.0.0.1:${upstreamPort}/cerebras/v1/chat/completions`;

  const server = proxy.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  proxyServer = server;
  proxyPort = server.address().port;
});

test.after(async () => {
  if (proxyServer) await new Promise(resolve => proxyServer.close(resolve));
  await new Promise(resolve => upstream.close(resolve));
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Unit-ish helpers
// ---------------------------------------------------------------------------
test('estimateTokens cuenta partes de contenido y tool_calls', () => {
  const arrayContent = proxy.estimateTokens([
    { role: 'user', content: [{ type: 'text', text: 'hola mundo' }, { type: 'image_url', image_url: { url: 'x' } }] },
  ]);
  assert.ok(arrayContent > 0);
  assert.ok(Number.isFinite(arrayContent));

  const withTools = proxy.estimateTokens([
    { role: 'assistant', content: null, tool_calls: [{ id: 'a', function: { name: 'f', arguments: '{"a":1}' } }] },
  ]);
  assert.ok(withTools > 0);
});

// ---------------------------------------------------------------------------
// HTTP surface
// ---------------------------------------------------------------------------
test('escucha solo en 127.0.0.1 por defecto', async () => {
  const server = proxy.startProxyServer(0);
  await once(server, 'listening');
  assert.equal(server.address().address, '127.0.0.1');
  await new Promise(resolve => server.close(resolve));
});

test('/health devuelve la versión real y el host configurado', async () => {
  const res = await getJson('/health');
  assert.equal(res.status, 200);
  assert.equal(res.json.version, pkg.version);
  assert.equal(res.json.host, '127.0.0.1');
  assert.equal(res.json.status, 'healthy');
});

test('/v1/models lista los alias de tier', async () => {
  const res = await getJson('/v1/models');
  assert.equal(res.status, 200);
  assert.equal(res.json.object, 'list');
  assert.ok(res.json.data.some(m => m.id === 'tier-splus'));
});

test('rechaza una clave de proxy inválida y acepta x-api-key', async () => {
  const bad = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] }, { auth: 'nope' });
  assert.equal(bad.status, 401);

  const good = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] }, { auth: null, apiKeyHeader: PROXY_KEY });
  assert.equal(good.status, 200);
});

test('FLAP_API_KEY cambia la clave del proxy', async () => {
  process.env.FLAP_API_KEY = 'sk-env-key';
  try {
    const old = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(old.status, 401);
    const fresh = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] }, { auth: 'sk-env-key' });
    assert.equal(fresh.status, 200);
  } finally {
    delete process.env.FLAP_API_KEY;
  }
});

test('CORS: solo orígenes locales por defecto', async () => {
  const body = { model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] };
  const local = await callChat(body, { origin: 'http://localhost:3000' });
  assert.equal(local.headers['access-control-allow-origin'], 'http://localhost:3000');

  const remote = await callChat(body, { origin: 'https://evil.example' });
  assert.equal(remote.headers['access-control-allow-origin'], undefined);

  process.env.FLAP_CORS_ORIGIN = '*';
  try {
    const wildcard = await callChat(body, { origin: 'https://evil.example' });
    assert.equal(wildcard.headers['access-control-allow-origin'], '*');
  } finally {
    delete process.env.FLAP_CORS_ORIGIN;
  }
});

// ---------------------------------------------------------------------------
// Request body transformations
// ---------------------------------------------------------------------------
test('respeta max_tokens del cliente', async () => {
  upstreamLog = [];
  mode = {};
  const res = await callChat({ model: 'tier-s', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 200);
  assert.equal(lastUpstream().body.max_tokens, 50);
});

test('no añade max_tokens si el cliente no lo pide', async () => {
  upstreamLog = [];
  mode = {};
  await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal('max_tokens' in lastUpstream().body, false);
  assert.equal('max_completion_tokens' in lastUpstream().body, false);
});

test('traduce maxOutputTokens (Gemini) a max_tokens recortado', async () => {
  upstreamLog = [];
  mode = {};
  await callChat({ model: 'tier-s', maxOutputTokens: 100, messages: [{ role: 'user', content: 'hi' }] });
  const sent = lastUpstream().body;
  assert.equal(sent.max_tokens, 100);
  assert.equal('maxOutputTokens' in sent, false);
});

test('recorta un max_tokens exagerado al límite del modelo', async () => {
  upstreamLog = [];
  mode = {};
  await callChat({ model: 'tier-s', max_tokens: 999999, messages: [{ role: 'user', content: 'hi' }] });
  const sent = lastUpstream().body;
  assert.equal(sent.max_tokens, 8192);
});

test('max_completion_tokens también se recorta', async () => {
  upstreamLog = [];
  mode = {};
  await callChat({ model: 'tier-s', max_completion_tokens: 999999, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(lastUpstream().body.max_completion_tokens, 8192);
  assert.equal('max_tokens' in lastUpstream().body, false);
});

test('nunca toca tools ni tool_choice', async () => {
  upstreamLog = [];
  mode = {};
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }];
  await callChat({ model: 'tier-s', tools, tool_choice: 'auto', messages: [{ role: 'user', content: 'hi' }] });
  const sent = lastUpstream().body;
  assert.deepEqual(sent.tools, tools);
  assert.equal(sent.tool_choice, 'auto');
});

// ---------------------------------------------------------------------------
// Model / provider routing
// ---------------------------------------------------------------------------
test('tier-s empieza por un modelo del tier S, no por models[0]', async () => {
  upstreamLog = [];
  mode = {};
  await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] });
  const first = lastUpstream();
  const row = models.MODELS.find(m => m[0] === first.body.model && m[5] === first.who);
  assert.ok(row, `modelo ${first.body.model} no está en el catálogo de ${first.who}`);
  assert.equal(row[2], 'S');
});

test('un id exacto del catálogo se reenvía tal cual y solo a quien lo tiene', async () => {
  upstreamLog = [];
  mode = {};
  const res = await callChat({ model: 'qwen/qwen3-32b', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 200);
  assert.equal(upstreamLog.length, 1);
  assert.equal(upstreamLog[0].who, 'groq');
  assert.equal(upstreamLog[0].body.model, 'qwen/qwen3-32b');
});

test('proveedor/id elige ese proveedor', async () => {
  upstreamLog = [];
  mode = {};
  const res = await callChat({ model: 'groq/llama-3.3-70b-versatile', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 200);
  assert.equal(upstreamLog[0].who, 'groq');
  assert.equal(upstreamLog[0].body.model, 'llama-3.3-70b-versatile');
});

test('modelo desconocido se sustituye por el mejor del catálogo', async () => {
  upstreamLog = [];
  mode = {};
  const res = await callChat({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 200);
  assert.notEqual(lastUpstream().body.model, 'gpt-4o');
  const row = models.MODELS.find(m => m[0] === lastUpstream().body.model && m[5] === lastUpstream().who);
  assert.ok(row);
  // Providers are ordered by their best candidate: Cerebras has an S+ model.
  assert.equal(row[2], 'S+');
});

test('getApiModelId: zai envía el id sin prefijo', () => {
  assert.equal(models.getApiModelId('zai', 'zai/glm-5'), 'glm-5');
});

test('un 404 prueba el siguiente modelo del mismo proveedor', async () => {
  upstreamLog = [];
  seen404.clear();
  mode = { groq: '404-once' };
  const res = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 200);
  assert.ok(upstreamLog.length >= 2);
  assert.equal(upstreamLog[0].who, 'groq');
  assert.equal(upstreamLog[1].who, 'groq');
  assert.notEqual(upstreamLog[0].body.model, upstreamLog[1].body.model);
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------
test('streaming conserva tool_calls, role y finish_reason, y un solo [DONE]', async () => {
  mode = { groq: 'stream-tools', cerebras: 'stream-tools' };
  const res = await callChat({
    model: 'tier-s',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.ok(res.headers['x-provider']);
  assert.ok(res.body.includes('tool_calls'));
  assert.ok(res.body.includes('"role":"assistant"'));
  assert.ok(res.body.includes('finish_reason'));
  assert.equal((res.body.match(/\[DONE\]/g) || []).length, 1);
});

test('streaming soporta líneas SSE y UTF-8 partidos entre trozos TCP', async () => {
  mode = { groq: 'stream-split', cerebras: 'stream-split' };
  const res = await callChat({ model: 'tier-s', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const texts = res.body.split('\n\n')
    .filter(line => line.startsWith('data: {'))
    .map(line => {
      try {
        return JSON.parse(line.slice(6)).choices[0].delta.content;
      } catch {
        return '<<JSON ROTO>>';
      }
    });
  assert.equal(texts.join(''), 'Hola señor ñandú');
});

test('si el upstream se corta a mitad de stream no hay failover ni mezcla', async () => {
  mode = { groq: 'stream-die', cerebras: 'stream-die' };
  const res = await callChat({ model: 'tier-s', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.ok(res.body.includes('PARTIAL-FROM-groq'));
  assert.equal(res.body.includes('PARTIAL-FROM-cerebras'), false);
  assert.ok(res.body.includes('"error"'));
  assert.equal((res.body.match(/\[DONE\]/g) || []).length, 1);
});

test('streaming con todo fallando antes de enviar devuelve JSON con status', async () => {
  mode = { groq: '400', cerebras: '400' };
  const res = await callChat({ model: 'tier-s', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 400);
  assert.match(res.headers['content-type'], /application\/json/);
  assert.ok(res.body.includes('bad request'));
  assert.equal(res.body.includes('[DONE]'), false);
});

// ---------------------------------------------------------------------------
// Error classification / circuit breaker
// ---------------------------------------------------------------------------
test('un 400 del cliente no dispara el circuit breaker', async () => {
  mode = { groq: '400', cerebras: '400' };
  for (let i = 0; i < 3; i++) {
    const bad = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.includes('bad request'));
  }
  mode = {};
  const good = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(good.status, 200);
});

test('401 cuenta como fallo por clave y abre el breaker solo de ese proveedor', async () => {
  // llama-3.3-70b-versatile only exists on groq, so the breaker is exercised in isolation.
  mode = { groq: '401' };
  for (let i = 0; i < 3; i++) {
    const res = await callChat({ model: 'llama-3.3-70b-versatile', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 503);
  }

  const health = await getJson('/health');
  const groqBreaker = health.json.circuit_breaker.find(b => b.provider === 'groq#0');
  assert.ok(groqBreaker, 'no hay breaker para groq#0');
  assert.equal(groqBreaker.open, true);
  assert.ok(groqBreaker.failures >= 3);

  // Another provider must still be usable while groq's breaker is open.
  mode = {};
  const other = await callChat({ model: 'tier-s', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(other.status, 200);
  assert.equal(other.headers['x-provider'], 'cerebras');
});
