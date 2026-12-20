# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

---

## Version Scheme

- **v1.x** = Claude Code **CLI** + Proxy (before extension)
- **v2.x** = Claude Code **Extension** + Proxy (within Antigravity IDE)

---

# Version 2.x — Extension + Proxy

## [2.12.0] - 2026-12-21

### Added (v2.12 expansion)

- **Observability**: `proxy_upstream_errors_total{status}` counts non-2xx Cloud Code responses; `proxy_account_quota_remaining_ratio{account,model}` exposes per-account quota state (the account label is a short SHA-256 of the email; accounts without quota data report `model="*"` at `1`); `GET /health` now includes `accountDetails` with each configured account's `state`, `rateLimitResetTime` and cached `quota`, without credentials. Quota samples are refreshed by `/account-limits` and by the quota-aware rotation strategy.
- **Account rotation**: `ROTATION_STRATEGY` selects `sticky` (default, existing prompt-cache behaviour), `round-robin`, `least-used` or `quota-aware`. `quota-aware` fetches per-account quotas from `fetchAvailableModels`, caches them for `QUOTA_CACHE_TTL` ms (default 60000) and picks the available account with the most remaining quota for the requested model (unknown quota counts as full; ties prefer the least-used account). An unknown strategy stops startup with an error naming the accepted values. A `429` cools the account down for the upstream `Retry-After` (or reset time in the body, else `RATE_LIMIT_COOLDOWN`) and the request moves to another account.
- **Record/replay conformance fixtures**: `node src/index.js --record <dir>` (or `--record=<dir>`) captures the Anthropic request and the upstream Cloud Code exchange (URL path, status, headers, request body, response body or full SSE stream) as JSON fixtures. Secrets are redacted before writing: account API keys, refresh tokens and OAuth secrets become `[REDACTED]`, sensitive headers are masked and token patterns are scrubbed. `test/helpers/replay.mjs` replays fixtures end to end through `POST /v1/messages` against the scripted mock upstream; `test/fixtures/recorded/recorded-sse-basic.json` and `test/conformance/recorded.test.mjs` exercise the replay path.
- **Docker publish**: `.github/workflows/publish-image.yml` publishes `ghcr.io/muhib-karim/antigravity-claude-code-proxy` for `linux/amd64` and `linux/arm64` when a GitHub release is published, with `sbom: true` and `provenance: mode=max` via QEMU, Buildx, login and metadata actions.
- **Windows CI**: a `windows-latest` smoke job in `ci.yml` parses and loads `scripts/setup/antigravity-profile.ps1`, checks the setup helpers exist and runs the offline smoke tests (`tests/smoke/*.test.mjs`) on Windows. Dependencies install with `--ignore-scripts` because the smoke tests do not load the better-sqlite3 native binding.
- **Docs**: README sections for metrics/health, the rotation strategy table, Docker pull from GHCR, record/replay and a Windows-verified badge; `.env.example` documents `ROTATION_STRATEGY` and `QUOTA_CACHE_TTL`.

### Added
- **Optional Rust N-API v3 Accelerator (`rust/proxy-fast`)**: fat-LTO native crate accelerating single-pass SSE frame extraction & Google-to-Anthropic streaming translation (**2.45x**), linear-time token counting (**2.71x** single / **1.74x** batch), and linear-time URL/secret redaction (**2.60x**). Automatically falls back with 100% parity to pure JS (`src/utils/proxy-fast.js`) when unbuilt or when `PROXY_FORCE_JS=1` is set.
- **Parity Tests & Reproducible Benchmark**: added `test/unit/proxy-fast.test.mjs` (dual-mode native/JS parity + bounded cache eviction) and `benchmarks/bench_rust_accel.mjs` (`npm run build:rust`, `npm run bench`).
- **Release Assets & Companion Cross-Link**: upgraded `.github/workflows/release.yml` to build and attach a clean release tarball (`antigravity-claude-code-proxy-<tag>.tar.gz`) and `SHA256SUMS.txt` on GitHub Releases, and cross-linked the companion `Claude-Proxy-Extension` (10.5k+ Open VSX downloads) in `README.md`.

### Security & Hardening
- **SSE backpressure & stream cleanup**: added `writeSseChunk()` respecting `res.write()` drain/close events and client abort signals, guaranteed `reader.cancel()` in `finally` blocks across Google and Perplexity streaming paths, and guarded `sendError()` against writing to destroyed/ended sockets.
- **Atomic state persistence & bounded caches**: switched `model-override.json` and `session-models.json` writes to atomic temp-file + rename (`writeAtomicFileSync`), capped `sessionModels` at 2,000 entries and `signatureCache` at 5,000 entries (TTL sweep + oldest-entry eviction).
- **Upstream timeouts & log/error redaction**: added `AbortSignal.timeout()` to Perplexity API/session clients and `/perplexity-stats` fetches, redacted console log output, upstream error previews, and HTTP 500 error bodies via `redactString()`, and replaced O(n²) account-limit `.find()` scans with O(1) `Map` lookups.

### Changed
- **Node.js 22.13+ is required** (`engines.node: >=22.13.0`). Node 20 is end-of-life, better-sqlite3 13 needs Node 22 and ESLint 10 needs 22.13. CI tests on Node 22 and 24; `npm run doctor` checks for 22.13+.
- Dependencies: Express 5 (from 4), better-sqlite3 13, ESLint 10 with `@eslint/js` 10, c8 12, Prettier 3.9.10.
- Dependencies: `globals` 17 (dev). GitHub Actions: `actions/checkout` v7, `actions/deploy-pages` v5, `docker/setup-buildx-action` v4, `docker/build-push-action` v7 and `github/codeql-action` v4.
- Held npm majors (no non-security majors in this pass): `typescript` 7, `express-rate-limit` 8, `dotenv` 18 and `@types/node` 26. Each passed lint, type check and the test suite unchanged in a trial; `dotenv` 18 also prints a line at startup when a `.env` file exists. Dependabot now ignores `@types/node` majors, because the types follow the lowest supported runtime (`engines.node >=22.13`).
- CI: every job has a `timeout-minutes`; the checkouts in `ci.yml` and `codeql.yml` no longer keep the token in the git config; `npm run lint` fails above the current 21 warnings (`--max-warnings=21`).
- `SECURITY.md`: the supported version is 2.x, and vulnerabilities are reported through GitHub private vulnerability reporting on this repository.

### Fixed
- Express 5 migration: the 404 catch-all is a path-less handler (Express 5 rejects `'*'` routes), management routes answer their normal 400 instead of a 500 when a request has no JSON body, error responses never pass an invalid status to `res.status()`, the dashboard is served when the package lives under a hidden directory (e.g. `~/.nvm`), and startup exits with code 1 when the port is already in use instead of reporting that the server is running.
- **"This version of Antigravity is no longer supported"** (#2, #3): the proxy sent a stale Antigravity client version (`antigravity/1.11.5`) in the `User-Agent`, which Google's Cloud Code backend now rejects. The default is now `2.5.5`, and `ANTIGRAVITY_VERSION` overrides it. When the upstream still rejects the version, the client gets a `400 invalid_request_error` naming the version that was sent and explaining how to fix it (the hint is also logged once). The rejection is final whatever status carries it (400, 401, 403, 426, 429, 5xx): it is detected before any status-specific handling and is not retried, sent to the next Cloud Code endpoint, or moved to another account, in streaming and non-streaming requests alike.
- **Perplexity models answered an opaque `500 fetch failed`** (#1) when the separate Perplexity backend was not running. They now get a `503 api_error` that names the backend URL and the connection error (ECONNREFUSED, ENOTFOUND, ...) and says how to fix it; streaming requests get the same JSON status before any SSE is sent. HTTP errors from the backend are mapped like other upstream errors instead of all becoming 500: 429 becomes `400 invalid_request_error` by default (`429 rate_limit_error` with `RATE_LIMIT_STATUS=429`), keeping `retry-after`; 400/401/403/404/413 become their Anthropic types and other 4xx keep their status; 503 and 529 become `529 overloaded_error`; other 5xx become `502 api_error`.
- `/health`, `/readyz` and the `proxy_accounts` gauge reported an account as rate-limited after its cooldown had expired, until the next request selected an account.
- **Streaming dropped whitespace-only text chunks**: upstream text `"Hello"`, `"\n\n"`, `"World"` reached the client as `HelloWorld` (the non-streaming path kept the blank line). A whitespace-only chunk is now forwarded once a text block is open.
- **The last SSE event was lost when the upstream stream did not end with a newline**, in streaming requests and in non-streaming requests to thinking models: its text, stop reason and usage were dropped, so a truncated reply was reported as `end_turn` with 0 output tokens.
- **An invalid account hid an all-rate-limited pool**: with one invalid account next to cooling-down ones, requests failed at once with `500 "No accounts available"` instead of waiting or returning the rate-limit error with `retry-after`.
- **`GET /v1/models` rotated the sticky account**: with more than one account every model listing moved the following requests, and their prompt-cache affinity, to the next account.
- **Any error answer to a token refresh invalidated the account for good**: a single `503` from Google's token endpoint marked the account invalid on disk, and it was never selected again until it was re-added; a wrong `GOOGLE_OAUTH_CLIENT_SECRET` (`invalid_client`) did the same to every account. Only an `invalid_grant` answer marks the account invalid now. Every other failed refresh (5xx, 429, other OAuth errors such as `invalid_client` or `unauthorized_client`, a body that is not an OAuth error) parks the account for a short cooldown, like a network failure.
- **A token-refresh cooldown did not survive the next request**: when every usable account was parked after a failed token refresh (network failure, 5xx or 429), the optimistic rate-limit reset at the start of `POST /v1/messages` cleared that cooldown too, so each request retried the refresh against Google's token endpoint. The reset now leaves a token-refresh cooldown in place until it runs out; quota cooldowns are still reset optimistically.
- **Errors were treated as rate limits because of their text**: an upstream `400` whose message mentioned "rate limit" or 429 was re-sent up to `MAX_RETRIES` times and ended as `500 "Max retries exceeded"`. An upstream status now decides (only 429 is a rate limit); the text is used only for errors without a status.
- **Model switching matched inside words**: "it fails because pro users cannot log in" was read as "use pro" and changed the global model and the editor settings files. The switch verbs must now start a word.

### Added
- `ANTIGRAVITY_VERSION` setting (default `2.5.5`, dotted `x.y.z`; invalid values fall back with a warning).
- `PERPLEXITY_SERVER_URL` setting (default `http://localhost:8000`) for the Perplexity backend, used for chat completions and `/perplexity-stats`. It must be an http(s) base URL (a path such as `/base` is kept); values with credentials (`user:password@`), a query string or a fragment are refused with a warning that names the rule that failed (unparseable, not http(s), credentials, query string or fragment) without repeating the value, and the default is used.

### Removed
- `assets/screenshot.png`, an old dashboard screenshot that nothing referenced.
- `Antigravity-Claude-Code-Proxy/.github/workflows/publish.yml`, an npm-publish workflow that GitHub never ran (workflows only run from the repository root).
- The dangling `claude-proxy-ext-src` submodule entry (a gitlink with no `.gitmodules`). `actions/checkout` v7 runs `git submodule foreach` in its auth cleanup and failed every job with "No url found for submodule path"; v4 tolerated it. The extension lives in its own repository and `publish.yml` clones it fresh, so the folder is now git-ignored instead.

### Security
- Credentials embedded in URLs (`scheme://user:pass@host`) are masked as `scheme://***@host` in all redacted log lines and error responses, and the Perplexity backend URL is never logged or returned with credentials. The userinfo runs to the last `@` of the authority (which ends at the first `/`, `?`, `#` or `\`), so a password containing `@` or quotes is masked entirely while an `@` in the path or query is left alone; a single URL that cannot be parsed safely is logged as `[URL REDACTED]`.

### Tests
- Integration tests for both fixes: the `User-Agent` recorded by the mock upstream (default, override, invalid value), the "no longer supported" rejection (streaming and non-streaming), and a Perplexity backend that is down, failing (500/429/400/503/529, with and without `RATE_LIMIT_STATUS=429`), dropping a stream, or working; the version rejection with two Cloud Code endpoints and two accounts (exactly one upstream call for 400/401/403/426/429/500); `PERPLEXITY_SERVER_URL` with a base path, a query string, a fragment or credentials (logs and responses never contain the password); spawned test proxies refuse requests to the default backend `http://localhost:8000` in-process, so no test contacts a backend running there.
- v2.12 plan coverage (`test/integration/v212-plan.test.mjs`): `/metrics` exposition, request counter, latency histogram, retry counter, upstream error counter, account gauges and per-account quota gauge; `/health` shape, `accountDetails` and the 503 when initialisation fails; `/livez` and `/readyz`; cooldown for `Retry-After` after a 429, rotation to another account and recovery; `ROTATION_STRATEGY` round-robin, least-used, quota-aware and startup validation; `--record` redaction and recorded fixture replay; GHCR multi-arch publish workflow; Windows smoke job. All v2.12 plan items are built and their acceptance tests are enabled (no `todo` tests remain).
- Regression tests for the eight request-path fixes above, each failing before its fix: four conformance fixtures (41 in total; the scripted mock upstream can now send a raw stream body), account pool cases, a two-account `/v1/models` test, token refreshes answered with 503, 429, `invalid_grant`, `invalid_client`, `unauthorized_client` and a non-JSON 400, rate-limit classification, model-switch parsing, and the token-refresh cooldown across requests. `npm test` runs 431 tests, all passing: the v2.12 plan tests, plus unit tests for metrics/quota health, rotation strategies and the recorder, and the recorded replay conformance test.

## [2.11.0] - 2026-10-21

Conformance, resilience and hardening release. Everything is verified offline against a mock upstream; see [RELEASE_NOTES_v2.11.0.md](RELEASE_NOTES_v2.11.0.md).

### Added
- **Conformance suite**: 37 synthetic JSON fixtures (`test/fixtures/conformance/`) replayed against the real proxy and a scripted mock Cloud Code upstream. They cover request/response mapping, SSE event order, tool_use/tool_result round-trips, system prompts, stop reasons, usage fields, thinking models, 4xx/5xx/429 mapping with `retry-after`, timeouts, request validation and the header allow-list.
- **Resilience**: exponential backoff with full jitter and `Retry-After` support (`src/resilience/backoff.js`). 5xx, network and timeout failures are retried up to `UPSTREAM_RETRIES` times per request; timeouts at most once. A stream that has already reached the client is never retried. Retries stop when the client disconnects.
- **Error mapping** to Anthropic error types (400/401/403/404/413/429/502/504/529) with a `retry-after` header when the reset time is known (`src/http/error-mapper.js`). Exhausted quota stays a 400 by default; `RATE_LIMIT_STATUS=429` opts into 429.
- **Operability**: `GET /livez`, `GET /readyz` and `GET /metrics` (Prometheus text: requests, latency, upstream retries, account states). Graceful shutdown drains in-flight SSE streams; a second signal forces exit.
- **Hardening**: request validation with one clear 400 listing every problem, JSON 400/413 for malformed or oversized bodies (`REQUEST_BODY_LIMIT`, default `32mb`), an allow-list for routing headers, client credentials never forwarded upstream, secret redaction for console and log file, helmet-style security headers, and a per-client rate limit for management endpoints (`MANAGEMENT_RATE_LIMIT`).
- **Docker**: multi-stage image that runs as the non-root `node` user, with a healthcheck. CI builds it and smoke-runs it.
- **Quality gates**: `// @ts-check` + `tsc --noEmit`, ESLint and Prettier checks, c8 coverage gate (80% lines, statements, functions and branches on the core request path), CodeQL, Dependabot (npm, actions, Docker), Node 20 + 22 matrix.
- **Release workflow** (`.github/workflows/release.yml`): a `vX.Y.Z` tag builds the GitHub release from committed release notes and marks it Latest.

### Fixed
- Array `system` prompts (what Claude Code sends) were forwarded as `"[object Object]"`.
- `stop_sequences` were dropped.
- `tool_result` blocks were sent to Gemini named after the tool_use id instead of the tool.
- Tool-schema hints were appended twice. `const` reached Gemini unconverted. `sanitizeSchema` turned typeless enums into placeholder objects.
- An upstream 401 ended in "Max retries exceeded". It now retries once with a fresh token, then returns 401.
- Streaming requests that failed before the first event returned 200 with an in-stream error. They now get the real status and `retry-after`.

### Security
- The natural-language model-switch regexes ran in quadratic time on prompt text (ReDoS); they are now linear.
- Perplexity API key fragments and OAuth state fragments are no longer logged. Sign-in settings are kept apart from the OAuth client secret.
- Redaction covers Google, Anthropic and Perplexity keys, OAuth access and refresh tokens, JWT/cookie session tokens and OAuth client secrets.

### Changed
- `package.json` version now follows the proxy release scheme (`2.11.0`; it previously carried `4.1.0`). Node.js 20+ is required.
- Extension releases use `ext-vX.Y.Z` tags (`publish.yml`, `auto-release.yml`); `vX.Y.Z` tags are proxy releases only. Open VSX publishing is skipped when `OVSX_PAT` is missing or the version is already published.

---

## [2.10.0] - 2026-10-03

### Added
- Offline test suite (`node:test`): the real proxy runs against a mock Cloud Code server in a temp home, so `npm test` needs no accounts or network. The live suite moved to `npm run test:live`.
- GitHub Actions CI: lint and tests on Node 20 and 22, `npm audit` on runtime dependencies, and a gitleaks scan of the full history and working tree.
- `.env.example` documenting every setting; `HOST`, `PROXY_STATE_DIR`, `CORS_ALLOWED_ORIGINS` and `CLOUDCODE_ENDPOINTS` settings.

### Fixed
- Gemini function calls now return `stop_reason: tool_use` (streaming and non-streaming), so Claude Code tool loops continue.
- Per-session model selection (`X-Session-ID`) is no longer overwritten.
- With no accounts, `/v1/messages` fails fast with a clear error instead of hanging; `/v1/models` survives an upstream listing failure.
- A malformed `accounts.json` is no longer overwritten; transient token-refresh errors rotate to the next account instead of invalidating it.
- Windows setup scripts and the PM2 entry point pointed at the wrong paths.

### Security
- Binds to `127.0.0.1` by default; foreign `Origin` requests and non-local `Host` headers (DNS rebinding) are refused.
- Model names are validated before being written to editor `settings.json`; dashboard and OAuth error page escape server-provided values (XSS).
- Account, session and `.env` files are written with mode `0600`.
- The Google OAuth client secret is read from `GOOGLE_OAUTH_CLIENT_SECRET` instead of being embedded in source.
- Puppeteer (used only by Perplexity browser login) is now an optional peer dependency loaded on first use: the default install drops 148 packages and `npm audit` goes from 8 high advisories to 0.

---

## [2.9.0] - 2026-01-25

### Extension v4.3.0
- **Default Proxy Disabled**: Proxy no longer auto-starts on first install
- **Respects Extension State**: Proxy only starts when extension is enabled in Extension Manager
- **Removed Auto-Run Task**: Removed `tasks.json` startup task that launched proxy on folder open
- **Optional System Startup**: Users can manually enable system startup via `scripts/setup/SETUP_STARTUP.bat`

### Changed
- Extension defaults to disabled state on fresh install
- Proxy auto-starts ONLY when extension is enabled

---

## [2.8.0] - 2026-01-03

### Setup Improvements
- **PM2-Based Startup**: Proxy now runs via PM2 for robust background operation
- **Unified Setup Script**: `SETUP_STARTUP.bat` installs PM2, registers proxy, and configures auto-start
- **Window Independence**: Closing any IDE window no longer affects the proxy
- **Multi-User Ready**: Works with Claude Code CLI, Antigravity, VS Code, and terminals simultaneously

### Changed
- Removed VBS-based startup scripts (moved to `_archive/`)
- Updated README with PM2 instructions and auto-start guide
- `COMPLETE_SETUP.bat` now uses PM2 instead of `npm start`

### Fixed
- Proxy going offline when closing the project window

---

## [2.7.1] - 2026-01-03

### Extension v4.2.2
- **Proxy Toggle Fix**: Fixed toggle not working in offline state - now properly disables/enables
- **Correct Server Path**: PM2 fallback uses correct `server.js` entry point
- **Toggle Action Handling**: Model switcher correctly processes toggle in all states

---

## [2.7.0] - 2026-01-03

### Extension v4.1.1
- **Per-Window Model Selection**: Each window maintains its own model independently
- **Workspace Persistence**: Model choice persists per-workspace across restarts
- **Disabled Settings Watchers**: Fixed issue where global settings were overriding window-local models
- **No More Model Ping-Pong**: Multiple windows no longer conflict over model selection

### Proxy Fixes
- **Correct Entry Point**: PM2 now starts `index.js` instead of `server.js`
- **Session Persistence**: Models survive proxy restarts

---

## [2.6.0] - 2026-01-03

### Added
- **Per-Session Model Isolation**: Each Antigravity window and CLI terminal has its own model
- **Sessions Dashboard Tab**: View all active sessions with model, last used time, and delete option
- **Session Persistence**: Models are persisted per-session in `session-models.json` and survive proxy restarts
- **Auto-Restart on Crash**: Proxy automatically restarts via PM2, sessions resume with their models
- **Universal CLI Support**: Set permanent `ANTHROPIC_BASE_URL` env var for all terminals
- **Cross-Shell Wrappers**: `claude-session.bat` and `claude-session.sh` for per-folder sessions

### Changed
- Extension now uses `/session-model` API instead of `/active-model` for per-window isolation
- Dashboard Sessions page shows auto-session enabled status instead of manual setup instructions

### Fixed
- **Proxy Entry Point**: Fixed PM2 to start `index.js` instead of `server.js` (was causing immediate shutdown)
- **Model Reversion Issue**: Windows no longer affect each other's models

---

## [2.5.0] - 2026-01-02

### Added
- **IDE Account Switcher**: `$(account)` icon in status bar to manage Antigravity IDE accounts
- **Simplified 2-Icon Layout**: Account icon + Model name (shows "Offline" in red when proxy down)
- **Dashboard Improvements**: Yellow highlighted warning about UI name not updating

### Fixed
- **API Endpoint Mismatch**: Fixed `/set-model` → `/active-model` in extension
- **Model Sync**: Claude Code UI selection now syncs properly without reverting

---

## [2.4.0] - 2026-01-02

### Added
- **Direct OAuth Re-authentication**: Expired accounts can be re-authenticated from dashboard
- **Persistent Multi-State OAuth Server**: Supports unlimited back-to-back account additions
- **Auto-Refresh Dashboard**: Polls every 2 seconds after OAuth, shows ✅ toast on success
- **Enhanced OAuth Logging**: Detailed flow tracking with state IDs

### Fixed
- "OAuth flow already in progress" blocking back-to-back logins
- "State mismatch / CSRF attack" errors on consecutive OAuth attempts

---

## [2.3.0] - 2026-01-01

### Added
- **Per-Window Model Selection**: Each Antigravity window can use different models
- **Account Reset Countdown**: Dashboard shows Claude quota reset time per account
- **Dark Theme Dashboard**: Modern OpenAI/Apple-inspired design with Inter font

### Changed
- Model dropdown reordered: Claude → Gemini 3 → Gemini 2.5 → GPT → Other
- Health check polling now every 5 seconds

---

## [2.2.0] - 2026-01-01

### Added
- **PM2 Process Manager**: Automatic crash recovery and process management
- **Windows Startup Script**: Triple-layer auto-start protection
- **Material Design Dashboard**: Google Material Symbols, dark zinc palette

### Changed
- Startup task uses `pm2 resurrect` instead of direct `node` call

---

## [2.1.0] - 2026-01-01

### Added
- **Robust Model Routing**: Claude Code dropdown has highest priority
  - Haiku → `gemini-3-flash`
  - Opus → `claude-opus-4-5-thinking`
  - Sonnet/Default → `claude-sonnet-4-5-thinking`
  - Custom → Uses dashboard/status bar selection
- **Status Bar Sync**: Updates to show actual model being used
- **Faster Offline Detection**: 2-second timeout

### Fixed
- Status bar not updating when switching models via dropdown
- Model priority conflicts between dashboard and extension

---

## [2.0.0] - 2026-01-01

### Added
- **Status Bar Extension**: Real-time model indicator with emoji icons (⚡💎🎭🎵)
- **3-Second Polling**: Status bar auto-updates from `/active-model`
- **Model Change Notifications**: Toast when model changes via dashboard
- **Extension Model Mapping**: Modified `extension.js` for proper dropdown routing

### Changed
- Bidirectional sync between extension and proxy
- Updated README with showcase section

---

# Version 1.x — CLI + Proxy

## [1.2.0] - 2025-12-31

### Added
- **Smart Routing**: Extension dropdown pass-through support
- **Dashboard Override**: "Custom model" uses dashboard-selected model
- **Model Persistence**: Survives proxy restarts via `model-override.json`
- **Auto-Start**: Proxy starts on Antigravity open via `tasks.json`
- **Enhanced Logging**: Detailed route logging with source tracking

---

## [1.1.0] - 2025-12-30

### Added
- **Multi-Account Load Balancing**: 4 Google accounts with automatic rotation
- **Perplexity Integration**: GPT-5, Grok, Kimi, Claude via Perplexity
- **Beautiful Dashboard**: Real-time account monitoring at `localhost:8080`
- **Model Aliases**: Type `flash` instead of `gemini-3-flash`

---

## [1.0.0] - 2025-12-29

### Added
- Initial release
- Anthropic-compatible API proxy
- Google AI integration via Antigravity
- Basic streaming support
- CLI model switching with `/model` command
