Antigravity Claude Code Proxy **v2.12.0** closes the v2.11 roadmap gaps and adds operator-facing features. Everything is verified offline against scripted mock upstreams, plus a Windows smoke job and a multi-arch container publish.

## Highlights

- **Observability.** `/metrics` adds `proxy_upstream_errors_total{status}` and `proxy_account_quota_remaining_ratio{account,model}` (account labels are short email hashes, never identities). `/health` now includes `accountDetails`: each configured account's state, cooldown end and cached quota, without credentials.
- **Quota-aware account rotation.** `ROTATION_STRATEGY` selects `sticky` (default), `round-robin`, `least-used` or `quota-aware`. The quota-aware strategy fetches per-account quotas, caches them for `QUOTA_CACHE_TTL` (default 60 s) and picks the account with the most remaining quota for the requested model. A 429 cools the account down for the upstream `Retry-After`, and requests move to another account. Unknown strategies fail startup with a clear message.
- **Record/replay conformance fixtures.** `node src/index.js --record <dir>` captures the Anthropic request and the upstream exchange (including full SSE streams) as JSON fixtures with secrets redacted (`[REDACTED]`). The conformance suite replays recorded fixtures end to end through `POST /v1/messages`.
- **GHCR multi-arch publish.** Publishing a GitHub release builds and pushes `ghcr.io/muhib-karim/antigravity-claude-code-proxy` for `linux/amd64` and `linux/arm64`, with `sbom: true` and `provenance: mode=max`.
- **Windows smoke CI.** A `windows-latest` job parses and loads the PowerShell setup profile, checks the batch helpers and runs the offline smoke tests.
- **Tests and docs.** 431 offline tests, all passing (no `todo` placeholders remain). README covers metrics/health, the rotation strategy table, Docker pull from GHCR, record/replay and carries a Windows-verified badge.

## Upgrade notes

- Node.js **22.13+** is required.
- New settings: `ROTATION_STRATEGY` (default `sticky`, unchanged behaviour) and `QUOTA_CACHE_TTL` (default `60000`).
- `GET /health` keeps its existing fields and adds `accountDetails`.
- `--record <dir>` writes fixtures only when explicitly passed.

## Run it

```bash
docker pull ghcr.io/muhib-karim/antigravity-claude-code-proxy:latest
docker run --rm -p 127.0.0.1:8080:8080 -v agp-data:/data ghcr.io/muhib-karim/antigravity-claude-code-proxy:latest
```

Full details: [CHANGELOG.md](https://github.com/muhib-karim/Antigravity-Claude-Code-Proxy/blob/main/CHANGELOG.md). What this fork adds over [upstream](https://github.com/badrisnarayanan/antigravity-claude-proxy) (MIT): see the README section "Upstream and what this fork adds".
