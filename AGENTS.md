# AGENTS.md — free-llm-api-provider

## Project Overview

Self-contained Node.js CLI tool that runs a local OpenAI-compatible proxy with automatic failover across 25+ free LLM providers. Zero external dependencies. Published as `free-llm-api-provider` on npm.

**Entry point:** `src/cli.js` (also `src/proxy.js` when imported)
**CLI aliases:** `free-llm-api-provider` and `flap`
**Proxy URL:** `http://localhost:4000/v1/chat/completions`

## Critical Constraints

- **Zero dependencies** — `package.json.dependencies` is `{}`. Do NOT add npm packages. Use only Node.js built-ins.
- **No build step** — Direct `node src/cli.js`. No transpilation, bundling, or compilation.
- **Config lives outside repo** — `~/.free-llm-api-provider.json`. Never commit config or keys.
- **Tests use `node:test`** — Run `npm test` (`node --test test/`). No external test framework.

## Architecture

```
src/cli.js           → CLI commands, config wizard, process management
src/proxy.js         → HTTP proxy server, model routing, failover, classification
src/stream.js        → SSE line reader + thinking/chunk transformers
src/health-checker.js → On-demand provider ping with quota extraction
src/status-dashboard.js → Live terminal UI for provider health (`--status`)
src/models.js        → Static catalog of 238 models + routing helpers
src/config.js        → Config file I/O (~/.free-llm-api-provider.json) + proxy settings
src/providers.js     → Legacy provider metadata (models.js `sources` is what the proxy uses)
test/                → node:test suites (proxy, stream, config, models)
```

## Key Implementation Details

### Thinking Extraction (Critical)

The proxy extracts `<think>` / `<thought>` blocks from leading response content
and moves them to `reasoning_content`. This uses the **stateful**
`ThinkingExtractor` in `src/stream.js`:

- Tags may be split across chunks, and only a block at the **start** of the
  answer counts as reasoning (text that merely mentions the tags is left alone).
- `SseLineReader` buffers lines and decodes UTF-8 with `StringDecoder`, because
  both lines and multi-byte characters can be split across TCP chunks.
- `ChunkTransformer` preserves `role`, `tool_calls`, `finish_reason` and `usage`
  while moving content into `reasoning_content`.

- **Do not** replace this with regexes per chunk — split tags and split UTF-8
  will break it.
- Instances are per-request/per-stream and must live for the full stream.

### Routing and Failover

- Provider candidates are chosen from the request's `model`: `tier-*` alias,
  exact catalog id (checked **before** `provider/model` prefix parsing),
  `provider/model`, or best-models fallback. See `buildProviderPlan()`.
- Candidate models per provider are tried in order: on **404** the next model of
  the same provider (up to 3), on **400/413/422** the next provider.
- **Circuit breaker per provider key** (`provider#keyIndex`), threshold 3,
  reset 60 s. Network/timeout/401/403/408/409/429/5xx count as failures;
  client 4xx do not.
- **Sticky provider** is remembered per request type (the `model` string), not
  globally.
- **Mid-stream failures never fail over**: bytes for one provider are already on
  the wire. Emit one SSE error event, one `[DONE]`, close.
- Excluded from routing: Replicate (not OpenAI-compatible), CLI-only providers,
  providers past `shutdownDate`, and Cloudflare without `CLOUDFLARE_ACCOUNT_ID`.

### Health-Aware Routing (does not exist in the proxy)

The proxy process does **not** run background pings. `src/health-checker.js`
is used only on demand by `--status` and `--fiable`, and every ping is a real
request (free-tier quota). Do not start the checker inside the proxy process.

### Request Body Transformations

The proxy modifies incoming request bodies before forwarding:
- Removes `maxOutputTokens` (Google/Gemini format) — if it was the only limit it is translated (clamped) to `max_tokens`
- `max_tokens` / `max_completion_tokens` from the client are respected and clamped to the model ceiling; no limit is added when the client sends none
- Removes `responseModalities`, `safetySettings`, `generationConfig.maxOutputTokens`
- Maps `tier-*` aliases, exact catalog ids and `provider/model` to the real upstream model id (ZAI drops its `zai/` prefix)
- **Never** modifies `tools` or `tool_choice` — passes through transparently
- Enforces a 50 MB request-body limit (413) and a 60 s upstream inactivity timeout (`FLAP_TIMEOUT_MS`)

## Development Workflow

### Running Locally

```bash
# Install globally from local source
npm link

# Run the test suite
npm test

# Start proxy
flap
# or
node src/cli.js

# In another terminal, test
npm run check    # same as: flap test / node src/cli.js --test
flap status      # Live dashboard (60s refresh, uses quota)
flap --fiable    # 10s reliability analysis (uses quota)
```

### Adding a New Provider

1. Add models to `src/models.js` in the appropriate provider array
2. Add provider metadata to `src/providers.js`
3. Add env var mapping to `src/config.js` (`ENV_VARS`)
4. Add ping logic to `src/health-checker.js` if provider has special headers/auth
5. Test manually: configure key, run proxy, verify routing

### Publishing

```bash
npm version patch   # or minor/major
npm publish
```

No build step. The `files` field in `package.json` controls what gets published (`src/`, `README.md`, `LICENSE`).

## Common Gotchas

- **Groq tool calls**: Models in the Llama family often fail with 400 `tool_use_failed` when doing function calling. The proxy handles this via failover to other providers.
- **Streaming SSE format**: Chunks must start with `data: ` and end with `\n\n`. The proxy normalizes provider responses to this format.
- **Windows line endings**: Git may warn about LF→CRLF conversion. This is harmless.
- **Port 4000 conflicts**: If port is in use, `flap stop` then restart.

## Environment Variables

Keys can be set via env vars (highest priority) or config file. See `src/config.js` `ENV_VARS` for the full mapping. Common ones:

- `GROQ_API_KEY`
- `NVIDIA_API_KEY`
- `OPENROUTER_API_KEY`
- `GOOGLE_API_KEY`
- `CEREBRAS_API_KEY`

## Verification Checklist

Before committing changes:
- [ ] No API keys in code (run `grep -r "sk-" src/`)
- [ ] `npm test` is green (`node --test test/`)
- [ ] `npm pack --dry-run` includes only intended files
- [ ] Manual test: start the proxy with a temporary HOME and `GROQ_API_KEY=x`, then check `/health` responds and the socket is bound to `127.0.0.1`
- [ ] No new dependencies added to package.json
