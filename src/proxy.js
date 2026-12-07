/**
 * Proxy Server with Automatic Failover
 *
 * Self-contained Node.js proxy that routes OpenAI-compatible chat completion
 * requests across the configured providers. When one provider fails it tries
 * the next candidate; mid-stream failures never switch provider (that would
 * mix two different answers in a single response).
 */

const http = require('http');
const https = require('https');
const { loadConfig, getEnabledProviders, getAllApiKeys, getProxySettings } = require('./config');
const {
  MODELS,
  sources,
  getModelsByProvider,
  getModelLimits,
  getApiModelId,
  resolveProviderUrl,
  getTierAlias,
  sortModelsForTier,
  sortModelsByBest,
  getProviderAvailability,
} = require('./models');
const { SseLineReader, ChunkTransformer, cleanResponseObject } = require('./stream');

const PROXY_PORT = 4000;
const PROXY_VERSION = require('../package.json').version;

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_BODY_BYTES = 50 * 1024 * 1024;
const MAX_MODEL_ATTEMPTS = 3;

// Circuit breaker (per provider key, not per provider)
const CIRCUIT_THRESHOLD = 3;
const CIRCUIT_RESET_MS = 60000;

const DONE_MARKER = 'data: [DONE]\n\n';

const stats = {
  totalRequests: 0,
  successfulRequests: 0,
  failedRequests: 0,
  providerUsage: new Map(),
  errors: new Map(),
};

const circuitBreaker = new Map(); // breakerKey -> { failures, lastFailure, open }
const stickyProviders = new Map(); // requestType -> { providerKey, modelId }
const warned = new Set();

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class ProxyError extends Error {
  constructor(message, { status = 503, type = 'provider_error', details = null, body = null } = {}) {
    super(message);
    this.name = 'ProxyError';
    this.status = status;
    this.type = type;
    this.details = details;
    this.body = body;
  }
}

class UpstreamError extends Error {
  constructor(message, { kind = 'fail', status = 0, body = '', providerKey = null, modelId = null, midStream = false } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.kind = kind;
    this.status = status;
    this.body = body;
    this.providerKey = providerKey;
    this.modelId = modelId;
    this.midStream = midStream;
  }
}

/**
 * 401/403/408/409/429/5xx/network -> provider failure (trips the breaker).
 * 404 -> the model does not exist on this provider, try another model.
 * Other 4xx (400/413/422) -> bad request from the client, do not punish providers.
 */
function classifyUpstreamStatus(status) {
  if (status === 404) return 'next_model';
  if (status === 401 || status === 403 || status === 408 || status === 409 || status === 429) return 'fail';
  if (status >= 500) return 'fail';
  if (status >= 400) return 'client_error';
  return 'ok';
}

// ---------------------------------------------------------------------------
// Settings / helpers
// ---------------------------------------------------------------------------

function getSettings() {
  return getProxySettings(loadConfig());
}

function getTimeoutMs() {
  const parsed = parseInt(process.env.FLAP_TIMEOUT_MS, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

function bump(map, key, amount = 1) {
  map.set(key, (map.get(key) || 0) + amount);
}

// ---------------------------------------------------------------------------
// Token estimation (rough: ~3.5 chars per token)
// ---------------------------------------------------------------------------

function contentLength(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) total += partLength(part);
    return total;
  }
  if (content && typeof content === 'object') return JSON.stringify(content).length;
  return 0;
}

function partLength(part) {
  if (typeof part === 'string') return part.length;
  if (!part || typeof part !== 'object') return 0;
  if (typeof part.text === 'string') return part.text.length;
  if (part.image_url) return 85; // rough cost of an image reference
  if (part.input_audio) return 400;
  return JSON.stringify(part).length;
}

function estimateTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let chars = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    chars += contentLength(msg.content);
    if (msg.role) chars += String(msg.role).length;
    if (msg.tool_calls) chars += JSON.stringify(msg.tool_calls).length;
    if (msg.tool_call_id) chars += String(msg.tool_call_id).length;
    if (msg.name) chars += String(msg.name).length;
  }
  return Math.ceil(chars / 3.5) + messages.length * 4;
}

function estimateRequestTokens(reqBody) {
  let tokens = estimateTokens(reqBody.messages);
  if (Array.isArray(reqBody.tools) && reqBody.tools.length > 0) {
    tokens += Math.ceil(JSON.stringify(reqBody.tools).length / 3.5);
  }
  return tokens;
}

function contextFits(modelId, reqBody) {
  const limits = getModelLimits(modelId);
  const tokens = estimateRequestTokens(reqBody);
  return { fits: tokens <= limits.context, tokens, limit: limits.context };
}

// ---------------------------------------------------------------------------
// Circuit breaker (one bucket per provider key)
// ---------------------------------------------------------------------------

function breakerKey(providerKey, keyIndex) {
  return `${providerKey}#${keyIndex}`;
}

function isCircuitOpen(key) {
  const state = circuitBreaker.get(key);
  if (!state || !state.open) return false;
  if (Date.now() - state.lastFailure > CIRCUIT_RESET_MS) {
    state.open = false;
    state.failures = 0;
    return false;
  }
  return true;
}

function recordFailure(key) {
  let state = circuitBreaker.get(key);
  if (!state) {
    state = { failures: 0, lastFailure: 0, open: false };
    circuitBreaker.set(key, state);
  }
  state.failures++;
  state.lastFailure = Date.now();
  if (state.failures >= CIRCUIT_THRESHOLD) state.open = true;
}

function recordSuccess(key) {
  const state = circuitBreaker.get(key);
  if (!state) return;
  state.failures = 0;
  state.open = false;
}

// ---------------------------------------------------------------------------
// Routing plan
// ---------------------------------------------------------------------------

function normalizeRequestType(model) {
  return typeof model === 'string' && model.trim() ? model.trim().toLowerCase() : '(default)';
}

function attachKeys(entries, config) {
  const plan = [];
  for (const entry of entries) {
    const keys = getAllApiKeys(config, entry.key);
    if (keys.length === 0) continue;
    plan.push({
      ...entry,
      keys: keys.map((apiKey, keyIndex) => ({ apiKey, keyIndex })),
    });
  }
  return plan;
}

/**
 * Resolve the client's `model` into an ordered list of
 * { key, modelChain } provider entries.
 *
 *  - tier-splus|s|aplus|a|aminus|bplus|b|c -> that tier first, then better, then worse
 *  - exact catalog id -> only providers that have that exact id
 *  - provider/id -> that provider
 *  - unknown/empty -> each provider's best models
 */
function buildProviderPlan(requestedModel, config) {
  const raw = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  const tier = getTierAlias(raw);
  const enabled = getEnabledProviders(config).filter(key => {
    const availability = getProviderAvailability(key);
    if (!availability.usable) {
      warnOnce(`unavailable:${key}`, `[proxy] Not routing to ${key}: ${availability.reason}`);
      return false;
    }
    return true;
  });

  if (raw && !tier) {
    // Exact catalog id wins over "provider/model" prefix parsing, because ids
    // like qwen/qwen3-32b are Groq model ids and `qwen` is also a provider.
    const exact = MODELS.filter(m => m[0] === raw);
    if (exact.length > 0) {
      const entries = enabled
        .filter(key => exact.some(m => m[5] === key))
        .map(key => ({ key, modelChain: [raw], rank: 0 }));
      if (entries.length > 0) return attachKeys(entries, config);
    }

    const slash = raw.indexOf('/');
    if (slash > 0) {
      const providerKey = raw.slice(0, slash);
      const modelId = raw.slice(slash + 1);
      if (modelId && enabled.includes(providerKey)) {
        return attachKeys([{ key: providerKey, modelChain: [modelId], rank: 0 }], config);
      }
    }
  }

  const entries = [];
  for (const key of enabled) {
    const models = getModelsByProvider(key);
    if (models.length === 0) continue;
    const ordered = tier ? sortModelsForTier(models, tier) : sortModelsByBest(models);
    entries.push({
      key,
      modelChain: ordered.map(m => m[0]).slice(0, MAX_MODEL_ATTEMPTS),
      rank: tier ? tierSortRank(ordered[0][2], tier) : tierSortRank(ordered[0][2], 'S+'),
    });
  }

  entries.sort((a, b) => a.rank - b.rank);
  return attachKeys(entries, config);
}

function tierSortRank(tier, targetTier) {
  const order = ['S+', 'S', 'A+', 'A', 'A-', 'B+', 'B', 'C'];
  const idx = order.indexOf(tier);
  const target = order.indexOf(targetTier);
  if (idx === -1) return 500;
  if (target === -1) return idx;
  if (idx === target) return 0;
  if (idx < target) return 100 + (target - idx);
  return 300 + (idx - target);
}

// Sticky is per request type (tier alias / model id), not global.
function applySticky(plan, requestType) {
  const sticky = stickyProviders.get(requestType);
  if (!sticky || plan.length === 0) return plan;
  const index = plan.findIndex(entry => entry.key === sticky.providerKey);
  if (index < 0) {
    stickyProviders.delete(requestType);
    return plan;
  }
  const entry = plan[index];
  if (sticky.modelId && entry.modelChain.includes(sticky.modelId)) {
    entry.modelChain = [sticky.modelId, ...entry.modelChain.filter(id => id !== sticky.modelId)];
  }
  if (index > 0) {
    plan.splice(index, 1);
    plan.unshift(entry);
  }
  return plan;
}

function rememberSticky(requestType, providerKey, modelId) {
  stickyProviders.set(requestType, { providerKey, modelId });
}

// ---------------------------------------------------------------------------
// Upstream request
// ---------------------------------------------------------------------------

function buildTargetUrl(providerKey) {
  const provider = sources[providerKey];
  if (!provider || !provider.url) return null;
  const url = resolveProviderUrl(provider.url);
  return url.includes('/chat/completions') ? url : `${url.replace(/\/$/, '')}/v1/chat/completions`;
}

function clampMaxTokens(value, limit) {
  const parsed = parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) return limit;
  return Math.min(parsed, limit);
}

/**
 * Build the body sent to the provider.
 * Client token limits are respected (clamped to the model ceiling); when the
 * client did not ask for a limit we do not invent one.
 */
function prepareRequestBody(reqBody, providerKey, modelId) {
  const body = JSON.parse(JSON.stringify(reqBody));
  const limits = getModelLimits(modelId);

  const geminiMax = body.maxOutputTokens;
  delete body.maxOutputTokens; // Google/Gemini format
  delete body.responseModalities;
  delete body.safetySettings;

  if (body.generationConfig && typeof body.generationConfig === 'object') {
    delete body.generationConfig.maxOutputTokens;
    if (Object.keys(body.generationConfig).length === 0) delete body.generationConfig;
  }

  for (const field of ['max_tokens', 'max_completion_tokens']) {
    if (body[field] !== undefined && body[field] !== null) {
      body[field] = clampMaxTokens(body[field], limits.output);
    }
  }
  if (body.max_tokens === undefined && body.max_completion_tokens === undefined
    && geminiMax !== undefined && geminiMax !== null) {
    body.max_tokens = clampMaxTokens(geminiMax, limits.output);
  }

  body.model = getApiModelId(providerKey, modelId);
  return body;
}

/**
 * Open an upstream request and resolve with the response once its status code
 * is known. Rejects with UpstreamError for HTTP errors, network errors,
 * timeouts and client aborts.
 */
function openUpstream(attempt, reqBody, { signal }) {
  const { providerKey, modelId, apiKey } = attempt;
  const targetUrl = buildTargetUrl(providerKey);
  const bodyStr = JSON.stringify(prepareRequestBody(reqBody, providerKey, modelId));

  return new Promise(resolve => {
    let settled = false;
    let upstreamReq = null;
    let onAbort = null;

    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = err => {
      cleanup();
      if (settled) return;
      settled = true;
      resolve({ error: err });
    };

    if (signal && signal.aborted) {
      fail(new UpstreamError('Client disconnected', { kind: 'aborted', providerKey, modelId }));
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (err) {
      fail(new UpstreamError(`Invalid provider URL: ${targetUrl}`, { kind: 'fail', providerKey, modelId }));
      return;
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const client = isHttps ? https : http;

    onAbort = () => {
      if (upstreamReq) upstreamReq.destroy();
      fail(new UpstreamError('Client disconnected', { kind: 'aborted', providerKey, modelId }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    upstreamReq = client.request({
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
        Authorization: `Bearer ${apiKey}`,
      },
      timeout: getTimeoutMs(),
    }, res => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        // Keep the abort listener alive so a client disconnect cancels the
        // upstream body too; it is removed when the response closes.
        res.on('close', cleanup);
        resolve(res);
        return;
      }
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        fail(new UpstreamError(
          `${providerKey} returned HTTP ${res.statusCode}`,
          {
            kind: classifyUpstreamStatus(res.statusCode),
            status: res.statusCode,
            body: data,
            providerKey,
            modelId,
          },
        ));
      });
      res.on('error', err => {
        fail(new UpstreamError(err.message, { kind: 'fail', status: res.statusCode, providerKey, modelId }));
      });
    });

    upstreamReq.on('error', err => {
      if (settled) {
        cleanup();
        return;
      }
      fail(new UpstreamError(err.message, { kind: 'fail', providerKey, modelId }));
    });

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy();
      fail(new UpstreamError(`Timeout after ${getTimeoutMs()}ms`, { kind: 'fail', providerKey, modelId }));
    });

    upstreamReq.end(bodyStr);
  });
}

async function performJsonAttempt(attempt, reqBody, { signal }) {
  const outcome = await openUpstream(attempt, reqBody, { signal });
  if (outcome.error) throw outcome.error;

  const res = outcome;
  const text = await new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', err => reject(new UpstreamError(err.message, {
      kind: 'fail',
      status: res.statusCode,
      providerKey: attempt.providerKey,
      modelId: attempt.modelId,
    })));
  });

  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new UpstreamError('Provider returned invalid JSON', {
      kind: 'fail',
      status: res.statusCode,
      body: text,
      providerKey: attempt.providerKey,
      modelId: attempt.modelId,
    });
  }

  cleanResponseObject(obj);
  if (obj && typeof obj === 'object' && obj.model) {
    obj.model = `${attempt.providerKey}/${attempt.modelId}`;
  }

  return {
    status: 200,
    body: JSON.stringify(obj),
    providerKey: attempt.providerKey,
    modelId: attempt.modelId,
    limits: getModelLimits(attempt.modelId),
  };
}

/**
 * Stream one provider answer to `onChunk`. `onStart` fires before the first
 * byte is written so headers can be flushed lazily. Resolves with
 * { sent: boolean } once the upstream stream ends cleanly.
 */
function performStreamAttempt(attempt, reqBody, { signal, onStart, onChunk }) {
  return new Promise((resolve, reject) => {
    let sent = false;
    let settled = false;
    let upstreamReq = null;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };

    const onAbort = () => {
      if (upstreamReq) upstreamReq.destroy();
      settle(reject, new UpstreamError('Client disconnected', { kind: 'aborted', providerKey: attempt.providerKey, modelId: attempt.modelId }));
    };

    const emit = text => {
      if (!sent) {
        sent = true;
        onStart({ providerKey: attempt.providerKey, modelId: attempt.modelId });
      }
      onChunk(text);
    };

    openUpstream(attempt, reqBody, { signal }).then(outcome => {
      if (settled) return;
      if (outcome.error) {
        settle(reject, outcome.error);
        return;
      }

      const res = outcome;
      upstreamReq = res.req || upstreamReq;
      const reader = new SseLineReader();
      const transformer = new ChunkTransformer();
      let upstreamDone = false;

      const processLines = lines => {
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (trimmed.startsWith(':')) continue; // SSE comment / keepalive
          let payload = trimmed;
          if (/^data\s*:/i.test(trimmed)) {
            payload = trimmed.replace(/^data\s*:/i, '').trim();
          } else if (!trimmed.startsWith('{')) {
            continue; // unknown SSE field (event:, id:, retry:)
          }
          if (!payload) continue;
          if (payload === '[DONE]') {
            upstreamDone = true;
            continue;
          }
          let parsed;
          try {
            parsed = JSON.parse(payload);
          } catch {
            warnOnce(`bad-json:${attempt.providerKey}`, `[proxy] ${attempt.providerKey} sent a malformed SSE payload; dropping it`);
            continue;
          }
          for (const chunk of transformer.transform(parsed)) {
            emit(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        }
      };

      res.on('data', chunk => {
        if (settled) return;
        try {
          processLines(reader.push(chunk));
        } catch (err) {
          settle(reject, new UpstreamError(err.message, {
            kind: 'fail',
            status: res.statusCode,
            providerKey: attempt.providerKey,
            modelId: attempt.modelId,
            midStream: sent,
          }));
        }
      });

      res.on('end', () => {
        if (settled) return;
        try {
          processLines(reader.end());
          for (const chunk of transformer.flush()) {
            emit(`data: ${JSON.stringify(chunk)}\n\n`);
          }
          settle(resolve, { sent, providerKey: attempt.providerKey, modelId: attempt.modelId, upstreamDone });
        } catch (err) {
          settle(reject, new UpstreamError(err.message, {
            kind: 'fail',
            status: res.statusCode,
            providerKey: attempt.providerKey,
            modelId: attempt.modelId,
            midStream: sent,
          }));
        }
      });

      const midStreamError = message => {
        settle(reject, new UpstreamError(message, {
          kind: 'fail',
          status: res.statusCode,
          providerKey: attempt.providerKey,
          modelId: attempt.modelId,
          midStream: sent,
        }));
      };
      res.on('error', err => midStreamError(err.message));
      res.on('aborted', () => midStreamError('Upstream aborted the stream'));
      res.on('close', () => {
        if (!res.complete) midStreamError('Upstream closed the stream before finishing');
      });
    }).catch(err => settle(reject, err));
  });
}

// ---------------------------------------------------------------------------
// Failover loops
// ---------------------------------------------------------------------------

function noteAttempt(attempt) {
  bump(stats.providerUsage, attempt.providerKey);
}

function attemptKey(attempt) {
  return breakerKey(attempt.providerKey, attempt.keyIndex);
}

function describeError(err) {
  if (!err) return 'unknown error';
  const status = err.status ? `HTTP ${err.status}: ` : '';
  return `${status}${err.message}`;
}

async function handleChatCompletions(reqBody, { signal = null } = {}) {
  const config = loadConfig();
  const requestType = normalizeRequestType(reqBody.model);
  const plan = applySticky(buildProviderPlan(reqBody.model, config), requestType);

  if (plan.length === 0) {
    throw new ProxyError('No providers configured or all of them are unusable', {
      status: 503,
      details: 'Add an API key with `free-llm-api-provider --config` or set e.g. GROQ_API_KEY.',
    });
  }

  const errors = [];
  let firstClientError = null;

  providerLoop:
  for (const entry of plan) {
    for (const modelId of entry.modelChain) {
      const fit = contextFits(modelId, reqBody);
      if (!fit.fits) {
        errors.push(`${entry.key}/${modelId}: context too small (${fit.tokens} > ${fit.limit})`);
        continue;
      }
      for (const keyInfo of entry.keys) {
        const bKey = breakerKey(entry.key, keyInfo.keyIndex);
        if (isCircuitOpen(bKey)) {
          errors.push(`${bKey}: circuit breaker open`);
          continue;
        }
        const attempt = {
          providerKey: entry.key,
          modelId,
          apiKey: keyInfo.apiKey,
          keyIndex: keyInfo.keyIndex,
        };
        noteAttempt(attempt);
        try {
          const result = await performJsonAttempt(attempt, reqBody, { signal });
          recordSuccess(bKey);
          rememberSticky(requestType, entry.key, modelId);
          return result;
        } catch (err) {
          errors.push(`${bKey}/${modelId}: ${describeError(err)}`);
          warnOnce(`log:${bKey}:${modelId}:${err.status || err.kind}`, `[proxy] ${bKey}/${modelId} failed: ${describeError(err)}`);
          if (err.kind === 'aborted') {
            throw new ProxyError('Client disconnected', { status: 499, type: 'client_error' });
          }
          if (err.kind === 'fail') recordFailure(bKey);
          if (err.kind === 'client_error') {
            firstClientError = firstClientError || err;
            continue providerLoop; // bad request: another provider may accept it
          }
          if (err.kind === 'next_model') break; // 404: next model of the same provider
        }
      }
    }
  }

  if (firstClientError) throw firstClientError;
  throw new ProxyError('All providers failed', { status: 503, details: errors.join(' | ') });
}

/**
 * Stream with failover. If the client already received bytes from a provider,
 * that provider's failure is terminal: emit an SSE error event and [DONE].
 */
async function handleStreaming(reqBody, { signal, onStart, onChunk }) {
  const config = loadConfig();
  const requestType = normalizeRequestType(reqBody.model);
  const plan = applySticky(buildProviderPlan(reqBody.model, config), requestType);

  if (plan.length === 0) {
    throw new ProxyError('No providers configured or all of them are unusable', {
      status: 503,
      details: 'Add an API key with `free-llm-api-provider --config` or set e.g. GROQ_API_KEY.',
    });
  }

  const errors = [];
  let firstClientError = null;

  providerLoop:
  for (const entry of plan) {
    for (const modelId of entry.modelChain) {
      const fit = contextFits(modelId, reqBody);
      if (!fit.fits) {
        errors.push(`${entry.key}/${modelId}: context too small (${fit.tokens} > ${fit.limit})`);
        continue;
      }
      for (const keyInfo of entry.keys) {
        const bKey = breakerKey(entry.key, keyInfo.keyIndex);
        if (isCircuitOpen(bKey)) {
          errors.push(`${bKey}: circuit breaker open`);
          continue;
        }
        const attempt = {
          providerKey: entry.key,
          modelId,
          apiKey: keyInfo.apiKey,
          keyIndex: keyInfo.keyIndex,
        };
        noteAttempt(attempt);
        try {
          const result = await performStreamAttempt(attempt, reqBody, { signal, onStart, onChunk });
          recordSuccess(bKey);
          rememberSticky(requestType, entry.key, modelId);
          return result;
        } catch (err) {
          if (err.midStream) {
            // Bytes of this provider's answer are already on the wire: never fail over.
            if (err.kind === 'fail') recordFailure(bKey);
            return {
              sent: true,
              providerKey: entry.key,
              modelId,
              error: err,
            };
          }
          errors.push(`${bKey}/${modelId}: ${describeError(err)}`);
          warnOnce(`log:${bKey}:${modelId}:${err.status || err.kind}`, `[proxy] ${bKey}/${modelId} failed: ${describeError(err)}`);
          if (err.kind === 'aborted') {
            throw new ProxyError('Client disconnected', { status: 499, type: 'client_error' });
          }
          if (err.kind === 'fail') recordFailure(bKey);
          if (err.kind === 'client_error') {
            firstClientError = firstClientError || err;
            continue providerLoop;
          }
          if (err.kind === 'next_model') break;
        }
      }
    }
  }

  if (firstClientError) throw firstClientError;
  throw new ProxyError('All providers failed', { status: 503, details: errors.join(' | ') });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function isAllowedOrigin(origin) {
  if (!origin) return null;
  const configured = (process.env.FLAP_CORS_ORIGIN || '').trim();
  if (configured) {
    if (configured === '*') return '*';
    return configured.split(',').map(o => o.trim()).filter(Boolean).includes(origin) ? origin : null;
  }
  try {
    const hostname = new URL(origin).hostname;
    if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) return origin;
  } catch {
    return null;
  }
  return null;
}

function applyCors(req, res) {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
  const allowed = isAllowedOrigin(origin);
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', allowed);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, err) {
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 503;
  // A client-side 4xx is the client's fault: give back the upstream body.
  if (err.kind === 'client_error' && err.body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(err.body);
    return;
  }
  sendJson(res, status, {
    error: {
      message: err.message || 'Proxy error',
      type: err.type || 'provider_error',
      details: err.details || null,
    },
  });
}

function requestApiKey(req) {
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const bearer = auth.replace(/^Bearer\s+/i, '').trim();
  return bearer || (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        req.removeAllListeners('data');
        req.resume();
        reject(new ProxyError(`Request body exceeds ${MAX_BODY_BYTES} bytes`, {
          status: 413,
          type: 'invalid_request_error',
        }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', err => {
      if (!tooLarge) reject(new ProxyError(`Failed to read request body: ${err.message}`, { status: 400 }));
    });
    req.on('aborted', () => reject(new ProxyError('Client disconnected', { status: 400 })));
  });
}

function listTierModels() {
  const tiers = [
    ['tier-splus', 'S+ Tier (Elite)', '70%+ SWE-bench - Best for complex refactors'],
    ['tier-s', 'S Tier (Excellent)', '60-70% SWE-bench - Reliable for most tasks'],
    ['tier-aplus', 'A+ Tier (Very Capable)', '50-60% SWE-bench - Great alternatives'],
    ['tier-a', 'A Tier (Solid)', '40-50% SWE-bench - Good general use'],
    ['tier-aminus', 'A- Tier (Decent)', '35-40% SWE-bench - Simpler tasks'],
    ['tier-bplus', 'B+ Tier (Capable)', '30-35% SWE-bench - Small tasks'],
    ['tier-b', 'B Tier (Entry)', '20-30% SWE-bench - Default fallback'],
    ['tier-c', 'C Tier (Basic)', '<20% SWE-bench - Last resort'],
  ];
  return tiers.map(([id]) => ({
    id,
    object: 'model',
    owned_by: 'free-llm-api-provider',
    created: 1700000000,
  }));
}

function healthPayload() {
  const settings = getSettings();
  const config = loadConfig();
  const plan = buildProviderPlan('', config);
  return {
    status: 'healthy',
    version: PROXY_VERSION,
    host: settings.host,
    port: settings.port,
    providers: plan.length,
    total_requests: stats.totalRequests,
    successful_requests: stats.successfulRequests,
    failed_requests: stats.failedRequests,
    healthy_endpoints: plan
      .filter(entry => entry.keys.some(k => !isCircuitOpen(breakerKey(entry.key, k.keyIndex))))
      .map(entry => sources[entry.key]?.name || entry.key),
    circuit_breaker: Array.from(circuitBreaker.entries()).map(([key, value]) => ({
      provider: key,
      open: value.open,
      failures: value.failures,
    })),
  };
}

async function handleChatRequest(req, res) {
  const settings = getSettings();
  if (requestApiKey(req) !== settings.apiKey) {
    sendJson(res, 401, {
      error: {
        message: 'Invalid API key. Use the proxy key configured with FLAP_API_KEY or the "proxy" section of the config file.',
        type: 'invalid_request_error',
        details: null,
      },
    });
    return;
  }

  let requestBody;
  try {
    const raw = await readBody(req);
    requestBody = JSON.parse(raw || '{}');
  } catch (err) {
    if (err instanceof ProxyError) {
      sendError(res, err);
      return;
    }
    sendError(res, new ProxyError(`Invalid JSON body: ${err.message}`, {
      status: 400,
      type: 'invalid_request_error',
    }));
    return;
  }

  stats.totalRequests++;

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  if (requestBody.stream === true) {
    let headersSent = false;
    const startHeaders = ({ providerKey, modelId }) => {
      headersSent = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Provider': providerKey,
        'X-Model': modelId,
      });
    };

    try {
      const result = await handleStreaming(requestBody, {
        signal: controller.signal,
        onStart: startHeaders,
        onChunk: text => {
          if (!res.writableEnded) res.write(text);
        },
      });

      if (result.error) {
        stats.failedRequests++;
        if (!headersSent) startHeaders({ providerKey: result.providerKey, modelId: result.modelId });
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({
            error: {
              message: result.error.message || 'Provider failed mid-stream',
              type: 'provider_error',
              details: null,
            },
          })}\n\n`);
          res.write(DONE_MARKER);
          res.end();
        }
        return;
      }

      if (!headersSent) startHeaders({ providerKey: result.providerKey, modelId: result.modelId });
      stats.successfulRequests++;
      if (!res.writableEnded) {
        res.write(DONE_MARKER);
        res.end();
      }
    } catch (err) {
      stats.failedRequests++;
      if (headersSent) {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({
            error: {
              message: err.message || 'All providers failed',
              type: err.type || 'provider_error',
              details: err.details || null,
            },
          })}\n\n`);
          res.write(DONE_MARKER);
          res.end();
        }
        return;
      }
      sendError(res, err);
    }
    return;
  }

  try {
    const result = await handleChatCompletions(requestBody, { signal: controller.signal });
    stats.successfulRequests++;
    sendJson(res, result.status, JSON.parse(result.body), {
      'X-Provider': result.providerKey,
      'X-Model': result.modelId,
      'X-Model-Limit-Context': String(result.limits.context),
      'X-Model-Limit-Output': String(result.limits.output),
    });
  } catch (err) {
    stats.failedRequests++;
    sendError(res, err);
  }
}

function createServer() {
  return http.createServer((req, res) => {
    // A client that goes away mid-request must not crash the proxy.
    req.on('error', () => {});
    res.on('error', () => {});
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: { message: 'Bad request URL', type: 'invalid_request_error', details: null } });
      return;
    }

    if (pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, healthPayload());
      return;
    }

    if (pathname === '/stats' && req.method === 'GET') {
      sendJson(res, 200, {
        total_requests: stats.totalRequests,
        successful_requests: stats.successfulRequests,
        failed_requests: stats.failedRequests,
        provider_usage: Object.fromEntries(stats.providerUsage),
        errors: Object.fromEntries(stats.errors),
      });
      return;
    }

    if (pathname === '/v1/models' && req.method === 'GET') {
      sendJson(res, 200, { object: 'list', data: listTierModels() });
      return;
    }

    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      handleChatRequest(req, res).catch(err => {
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        sendJson(res, 500, {
          error: { message: err.message || 'Internal proxy error', type: 'proxy_error', details: null },
        });
      });
      return;
    }

    sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error', details: null } });
  });
}

/**
 * Start the proxy on the configured host/port (127.0.0.1:4000 by default).
 */
function startProxyServer(port, host) {
  const settings = getSettings();
  const listenPort = Number.isInteger(port) && port >= 0 ? port : settings.port;
  const listenHost = host || settings.host;
  const server = createServer();

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(`❌ Port ${listenPort} is already in use on ${listenHost}.`);
      console.error('   Stop it with `free-llm-api-provider --stop` or pick another port with FLAP_PORT.');
      return;
    }
    console.error(`❌ Proxy server error: ${err.message}`);
  });

  server.listen(listenPort, listenHost, () => {
    const address = server.address();
    const actualPort = address && typeof address === 'object' ? address.port : listenPort;
    console.log(`🚀 Proxy server running on http://${listenHost}:${actualPort}`);
    console.log(`   Health: http://${listenHost}:${actualPort}/health`);
    console.log(`   API:    http://${listenHost}:${actualPort}/v1/chat/completions`);
    console.log(`   API key: ${settings.apiKey}`);
    console.log('   Change key/port/host with FLAP_API_KEY, FLAP_PORT, FLAP_HOST or the "proxy" config section.');
  });

  return server;
}

module.exports = {
  createServer,
  startProxyServer,
  PROXY_PORT,
  estimateTokens,
  estimateRequestTokens,
  classifyUpstreamStatus,
  buildProviderPlan,
  prepareRequestBody,
  isAllowedOrigin,
};

// If run directly
if (require.main === module) {
  startProxyServer();
}
