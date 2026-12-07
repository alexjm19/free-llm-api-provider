# free-llm-api-provider

<p align="center">
  <a href="https://www.npmjs.com/package/free-llm-api-provider">
    <img src="https://img.shields.io/npm/v/free-llm-api-provider.svg" alt="npm version">
  </a>
  <a href="https://www.npmjs.com/package/free-llm-api-provider">
    <img src="https://img.shields.io/npm/dw/free-llm-api-provider.svg" alt="npm downloads">
  </a>
  <a href="https://github.com/alexjm19/free-llm-api-provider/blob/main/LICENSE">
    <img src="https://img.shields.io/npm/l/free-llm-api-provider.svg" alt="MIT License">
  </a>
</p>

A **self-contained local LLM proxy** with **automatic failover** across 25+ free AI providers and 238 models. No external dependencies — install once, configure keys, forget about it.

> Stop managing API keys. Stop worrying about rate limits. Stop paying for AI.

## Why?

Free AI APIs break — rate limits, downtime, capacity issues. Your coding assistant dies mid-session.

**free-llm-api-provider** runs a local OpenAI-compatible proxy that automatically routes to the next available provider when one fails. Zero config after setup.

## What It Does

- **Automatic failover**: 429/500/timeout → switch provider automatically
- **Sticky provider (per request type)**: once a provider works for `tier-s`, it keeps using it until it fails
- **Multi-key support**: add several keys for the same provider; each key has its own circuit breaker
- **238 models** across 25 providers (NVIDIA, Groq, OpenRouter, Cerebras, etc.)
- **Model-accurate routing**: `tier-splus` (elite) → `tier-c`, exact catalog ids, and `provider/model` are all honoured
- **Tool-call safe streaming**: `role`, `tool_calls`, `finish_reason` and `usage` survive streaming
- **Status dashboard**: `--status` shows provider health, latency and quota (each refresh uses a little free quota)
- **10s reliability analysis**: `--fiable` finds the most stable provider right now (also uses quota)
- **OpenAI-compatible**: Works with Cursor, VS Code, Claude Desktop, OpenCode, any client
- **Self-contained**: Built-in config manager + model catalog + health checker. No separate tools needed.
- **Zero dependencies**: Pure Node.js. No Python, no Docker required.
- **Core replicated from free-coding-models**: Uses the same ping/quota/extraction logic

## Supported Providers

| # | Provider | Models | Free Tier | Env Var |
|---|----------|--------|-----------|---------|
| 1 | NVIDIA NIM | 46 | ~40 RPM (no CC) | `NVIDIA_API_KEY` |
| 2 | Groq | 8 | 30 RPM, 1K-14.4K/day | `GROQ_API_KEY` |
| 3 | Cerebras | 4 | 30 RPM, 1M tokens/day | `CEREBRAS_API_KEY` |
| 4 | OpenRouter | 25 | 50/day free, 1K/day with $10 | `OPENROUTER_API_KEY` |
| 5 | SambaNova | 13 | Dev tier generous | `SAMBANOVA_API_KEY` |
| 6 | Hyperbolic | 13 | $1 free credits | `HYPERBOLIC_API_KEY` |
| 7 | Cloudflare | 15 | 10K neurons/day | `CLOUDFLARE_API_TOKEN` |
| 8 | Google AI Studio | 6 | 14.4K/day | `GOOGLE_API_KEY` |
| 9 | ZAI | 7 | Generous quota | `ZAI_API_KEY` |
| 10 | Scaleway | 10 | 1M free tokens | `SCALEWAY_API_KEY` |
| 11 | SiliconFlow | 6 | 100/day + $1 credits | `SILICONFLOW_API_KEY` |
| 12 | + 14 more | | | |

Cloudflare also needs `CLOUDFLARE_ACCOUNT_ID` set: the proxy substitutes it in
the endpoint URL. Without it, Cloudflare is left out of routing (with a one-time
warning). Replicate is not OpenAI-compatible and is never used by the proxy.

## Quick Start

### 1. Install

```bash
npm install -g free-llm-api-provider
```

### 2. Configure API Keys (One-time)

```bash
free-llm-api-provider --config
```

Interactive wizard prompts for keys. Need only **one** to start. More = better failover.

**Recommended first key**: Groq — https://console.groq.com/keys (30 RPM, no credit card)

**You can also set keys via environment variables:**
```bash
export GROQ_API_KEY="your_key_here"
export NVIDIA_API_KEY="your_key_here"
export OPENROUTER_API_KEY="your_key_here"
```

**Multi-key support**: You can add multiple keys for the same provider:
```bash
# In the config wizard, add a key, then add another for the same provider
# The proxy will try all keys before failing over to the next provider
```

**Where are keys stored?**
- Config file: `~/.free-llm-api-provider.json` (outside project directory)
- Or via environment variables (env vars override config file)

### Changing the proxy key, host or port

The proxy is **not** a public service: by default it listens on `127.0.0.1:4000`
and only accepts requests that carry its own key.

The key your clients must send is configurable (this answers
[issue #1](https://github.com/alexjm19/free-llm-api-provider/issues/1)):

```bash
# Option A: environment variables (highest priority)
export FLAP_API_KEY="sk-my-own-key"
export FLAP_PORT=4000          # default 4000
export FLAP_HOST=127.0.0.1     # default 127.0.0.1; use 0.0.0.0 to expose it on the LAN
free-llm-api-provider

# Option B: config file (~/.free-llm-api-provider.json)
# "proxy": { "apiKey": "sk-my-own-key", "port": 4000, "host": "127.0.0.1" }
```

Clients can send the key as `Authorization: Bearer <key>` or `x-api-key: <key>`.
Use the same value in Cursor/VS Code/OpenCode/Claude Desktop.

CORS is limited to `localhost` and `127.0.0.1` origins. Set `FLAP_CORS_ORIGIN`
to a comma-separated list of allowed origins (or `*`) only if you really need to
call the proxy from a browser page.

`free-llm-api-provider --help` prints the key, host and port currently in use.

### 3. Start Proxy

```bash
free-llm-api-provider
```

Proxy runs at `http://localhost:4000`.

### 4. Configure Your AI Client

| Client | Base URL | API Key |
|--------|----------|---------|
| Cursor | `http://localhost:4000/v1` | `sk-free-llm-api-provider` |
| VS Code | `http://localhost:4000/v1` | `sk-free-llm-api-provider` |
| Claude Desktop | `http://localhost:4000/v1` | `sk-free-llm-api-provider` |
| OpenCode | `http://localhost:4000/v1` | `sk-free-llm-api-provider` |

## CLI Commands

All commands work **with or without `--`**:

```bash
# Start proxy (default)
free-llm-api-provider
free-llm-api-provider start

# Interactive config wizard
free-llm-api-provider --config
free-llm-api-provider config

# Show current config
free-llm-api-provider --show
free-llm-api-provider show

# Provider health dashboard (refreshes every 60s; makes real requests — uses quota)
free-llm-api-provider --status
free-llm-api-provider status

# 10-second reliability analysis (makes real requests — uses quota)
free-llm-api-provider --fiable
free-llm-api-provider fiable

# List all 238 models
free-llm-api-provider --models
free-llm-api-provider models

# List S+ tier only
free-llm-api-provider --models --tier S+
free-llm-api-provider models --tier S+

# List models for specific provider
free-llm-api-provider --models --provider groq
free-llm-api-provider models --provider groq

# Stop / restart proxy
free-llm-api-provider --stop
free-llm-api-provider stop
free-llm-api-provider --restart
free-llm-api-provider restart

# View proxy logs
free-llm-api-provider --logs
free-llm-api-provider logs

# Test proxy health
free-llm-api-provider --test
free-llm-api-provider test
```

### Shortcuts with `flap` alias

After installation, you can also use the shorter `flap` command:

```bash
flap status          # Same as free-llm-api-provider --status
flap test            # Same as free-llm-api-provider --test
flap stop            # Same as free-llm-api-provider stop
flap restart         # Same as free-llm-api-provider restart
flap show            # Same as free-llm-api-provider --show
flap models          # Same as free-llm-api-provider --models
flap fiable          # Same as free-llm-api-provider --fiable
flap logs            # Same as free-llm-api-provider --logs
flap config          # Same as free-llm-api-provider --config
```

## API Usage

### Python

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:4000/v1",
    api_key="sk-free-llm-api-provider"
)

response = client.chat.completions.create(
    model="tier-splus",  # or tier-s, tier-aplus, tier-a, tier-b
    messages=[{"role": "user", "content": "Write hello world in Rust"}]
)
print(response.choices[0].message.content)
```

### cURL

```bash
curl http://localhost:4000/v1/chat/completions \
  -H "Authorization: Bearer sk-free-llm-api-provider" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "tier-splus",
    "messages": [{"role": "user", "content": "Hi"}]
  }'
```

## How Failover Works

### Model selection

The `model` field of the request decides which candidates are tried, in order:

| Request `model` | Behaviour |
|---|---|
| `tier-splus`, `tier-s`, `tier-aplus`, `tier-a`, `tier-aminus`, `tier-bplus`, `tier-b`, `tier-c` | Models of that tier first, then better tiers, then worse ones |
| Exact catalog id (e.g. `llama-3.3-70b-versatile`, `qwen/qwen3-32b`) | Only providers that have that exact id; the id is sent unchanged |
| `provider/model` (e.g. `groq/openai/gpt-oss-120b`) | That provider only |
| Unknown or empty | Each provider's best models |

Providers are tried in order of their best candidate. A **sticky** provider is
remembered per request type (per `model` value), so `tier-s` and a concrete id
have independent stickiness.

### Failover and error classification

```
Request → NVIDIA → 429 rate limit     → provider failure, next provider
        → Groq   → 404 model missing  → next model of Groq (up to 3)
        → Cerebras → 400 bad request  → next provider (no breaker)
        → OpenRouter → SUCCESS ✓
```

- **401/403/408/409/429/5xx/network/timeout** count as a provider failure.
- **404** means the model does not exist there: try the next model of the same provider.
- **Other 4xx (400/413/422)** are the client's fault: move to the next provider
  without opening any circuit breaker. If every provider answers with a client
  error, the proxy returns that upstream status and body.
- If everything fails without a client error, the answer is `503` in OpenAI
  error format: `{"error":{"message","type","details"}}`.

**Circuit breaker (per key):** after 3 consecutive failures a key is skipped
for 60 seconds. Keys are tracked independently (`groq#0`, `groq#1`, …), so a
broken first key does not hide the rest.

**Sticky provider optimization (per request type):**
```
Request 1 (tier-s): try candidates until one works → OpenRouter ✅
Request 2 (tier-s): OpenRouter directly (fast!)
Request N (tier-s): OpenRouter fails → next candidate → NVIDIA ✅
```

**Multi-key failover:**
```
Groq key 1 → 401 ❌  (breaker for groq#0)
Groq key 2 → 429 ❌
Groq key 3 → 200 ✅  ← stays here until it fails
```

### Streaming

SSE lines are parsed with a stateful reader (lines and UTF-8 characters may be
split across TCP chunks) and transformed with a stateful chunk rewriter that
keeps `role`, `tool_calls`, `finish_reason` and `usage`. `<think>` / `<thought>`
blocks at the start of the answer move to `reasoning_content`.

If a provider dies **mid-stream**, the proxy never switches provider (that
would mix two answers in one response). It emits one SSE error event, then
`[DONE]`, and closes. If nothing was sent to the client yet, normal failover
continues; if every candidate fails, the client gets a JSON error with a real
HTTP status.

## Model Tiers

Tiers based on SWE-bench scores (coding benchmark), replicated from free-coding-models:

| Tier | Score | Description |
|------|-------|-------------|
| `S+` | 70%+ | Frontier models. Best for complex refactors, architecture decisions |
| `S`  | 60-70% | Excellent coding models. Reliable for most tasks |
| `A+` | 50-60% | Very capable. Great alternatives to frontier models |
| `A`  | 40-50% | Solid performers. Good for general coding |
| `A-` | 35-40% | Decent. Usable for simpler tasks |
| `B+` | 30-35% | Capable for smaller tasks and quick scripts |
| `B`  | 20-30% | Entry-level. Default fallback tier |
| `C`  | <20%   | Basic models. Last resort only |

Use tier aliases in requests: `tier-splus`, `tier-s`, `tier-aplus`, `tier-a`, `tier-aminus`, `tier-bplus`, `tier-b`

## Config File

Stored at `~/.free-llm-api-provider.json`:

```json
{
  "apiKeys": {
    "groq": ["gsk_key1", "gsk_key2"],
    "nvidia": "nvapi-key1",
    "openrouter": "sk-or-key1"
  },
  "providers": {
    "groq": { "enabled": true },
    "nvidia": { "enabled": true }
  },
  "proxy": {
    "apiKey": "sk-free-llm-api-provider",
    "host": "127.0.0.1",
    "port": 4000
  }
}
```

`proxy` is optional: `FLAP_API_KEY`, `FLAP_HOST` and `FLAP_PORT` override it.

**Priority order:**
1. Environment variables (highest priority)
2. Config file keys
3. Multiple keys per provider (tries all before failing over)

## Troubleshooting

**"No providers configured"**
→ Run `free-llm-api-provider --config`

**"Port 4000 in use"**
→ `free-llm-api-provider --stop` (it only kills the process listening on the
  configured port, not your IDE's connections), or start with `FLAP_PORT=4001`.

**"401 Invalid API key" from the proxy**
→ Send the key printed by `free-llm-api-provider --help` (default
  `sk-free-llm-api-provider`), or the one set with `FLAP_API_KEY` / `proxy.apiKey`.

**"Rate limit errors"**
→ Normal with free APIs. Proxy auto-switches. Add more providers for better coverage.

**"All providers failed"**
→ Check your API keys are valid with `free-llm-api-provider --show`

## Architecture

- **CLI + Config**: Pure Node.js, zero runtime dependencies
- **Model Catalog**: 238 models with tiers, replicated from free-coding-models
- **Proxy**: Node.js HTTP proxy with model/tier routing, per-key circuit breaker, sticky routing and failover
- **Streaming**: stateful SSE line reader + chunk transformer (`src/stream.js`)
- **Multi-key**: tries all keys of a provider before failing over; one breaker per key
- **Status Dashboard**: live terminal UI (`--status`). It pings every configured provider with a tiny real request, so it consumes free quota; it refreshes every 60 s
- **Reliability Analysis**: 10s analysis mode to find the most stable provider (`--fiable`). Also makes real requests
- **Health Checker**: the ping/quota logic lives in `src/health-checker.js` and is used on demand by `--status` / `--fiable`. The proxy process does **not** run background pings

## Testing

```bash
npm test         # node --test test/ (proxy, streaming, config, routing)
npm run check    # node src/cli.js --test (is a proxy already running?)
```

## License

MIT — Use freely, modify freely, no warranty.

## Star History

<a href="https://www.star-history.com/?repos=alexjm19%2Ffree-llm-api-provider">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=alexjm19/free-llm-api-provider&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=alexjm19/free-llm-api-provider&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=alexjm19/free-llm-api-provider&type=date&legend=top-left" />
 </picture>
</a>
