# Changelog

All notable changes to this project are documented here.

## 1.0.1 — 2025-12-07

Bug-fix release. The proxy no longer mixes answers, leaks credentials to the
LAN, ignores client token limits, or punishes every provider for one bad
request.

### Security

- The proxy now listens on `127.0.0.1` by default instead of all interfaces
  (`::`). Use `FLAP_HOST` or the `proxy.host` config key to expose it on purpose.
- CORS is restricted to `localhost` / `127.0.0.1` origins. `FLAP_CORS_ORIGIN`
  accepts a comma-separated allow-list or `*`.
- The proxy API key is configurable (`FLAP_API_KEY`, `proxy.apiKey`) and the
  client may send it as `Authorization: Bearer` or `x-api-key` (issue #1).

### Correctness

- Streaming is parsed with a stateful SSE reader: lines split across TCP chunks
  and multi-byte UTF-8 characters split across chunks no longer produce broken
  JSON for the client.
- Streaming no longer drops `role`, `tool_calls`, `finish_reason` or `usage`
  deltas, so agent clients (Cursor, OpenCode) receive complete tool calls.
- Exactly one `[DONE]` is sent per stream; the upstream `[DONE]` and SSE
  comments are ignored.
- A mid-stream failure no longer fails over and writes a second provider's
  answer into the same response. It emits one SSE error event, `[DONE]`, and
  closes. If nothing was sent yet, failover proceeds normally.
- When every provider fails before streaming starts, the client gets a JSON
  error with a real HTTP status instead of an implicit `200` SSE response.
- `max_tokens` / `max_completion_tokens` from the client are respected and
  clamped to the model ceiling; nothing is added when the client omits them.
  Gemini's `maxOutputTokens` is translated to `max_tokens`.
- Provider errors are classified instead of always tripping the circuit
  breaker: 401/403/408/409/429/5xx/network/timeout count as provider failures,
  404 tries the next model of the same provider, and 400/413/422 move on to the
  next provider without opening the breaker. Client 4xx bodies are passed back
  to the client; otherwise the proxy answers 503 in OpenAI error format.
- The circuit breaker is tracked per provider **key** (`provider#keyIndex`), so
  the fourth key of a provider is still tried. Reset window is 60 s.
- Model routing honours the request: `tier-*` aliases pick that tier first, then
  better and then worse models; an exact catalog id is sent only to providers
  that have it (checked before `provider/model` prefix parsing); `provider/model`
  targets that provider; unknown/empty falls back to each provider's best model.
  Sticky routing is per request type, not global.
- ZAI model ids are stripped of the catalog `zai/` prefix before calling the
  API.
- Cloudflare URLs get `{account_id}` substituted from `CLOUDFLARE_ACCOUNT_ID`;
  without it, Cloudflare is excluded from routing (with a one-time warning).
  Replicate (not OpenAI-compatible), CLI-only providers, and providers past
  their `shutdownDate` are also excluded.
- Upstream timeout raised to 60 s of inactivity (`FLAP_TIMEOUT_MS`).
- The upstream request is aborted when the client disconnects, and request
  bodies larger than 50 MB are rejected with 413.
- Token estimation counts array content parts, tool calls and tool definitions
  instead of stringifying them to `[object Object]`.
- `/health` reports the real package version and `X-Provider` / `X-Model`
  headers identify the provider/model used. Streaming requests are counted in
  `/stats` too.
- Removed per-request DEBUG logging and the deprecated `url.parse`.

### Health checker / dashboard

- A 401 (`auth_error`) counts as a failure, so an invalid key no longer yields a
  high health score.
- `--status` refreshes every 60 s instead of every 10 s (each refresh is a real
  request against your free quota).

### CLI

- `readline` is only created by the config wizard, so starting the proxy no
  longer keeps stdin open.
- Wizard "Update key" now replaces the key (`y`), with `a` to append another
  key to the list.
- `stop` kills only the process LISTENING on the configured port, not the IDE
  clients connected to it.
- `--opencode-config` no longer overwrites an unparseable (JSONC) config; it
  aborts and explains. It looks for `~/.config/opencode/opencode.json(c)` first
  and uses the configured proxy key/port.
- Help and startup messages show the real key/host/port and how to change them;
  a busy port gets a clear message.

### Repo

- `.gitignore` no longer ignores `*.json`, so `package.json` is tracked.
- Added a `node:test` suite (`npm test`) covering the proxy, streaming helpers,
  config and model routing. The old `npm test` (CLI self-check) is now
  `npm run check`.
- README/AGENTS updated to describe what the code actually does.
