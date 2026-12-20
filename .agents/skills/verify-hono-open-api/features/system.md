# System probes, metrics & OpenAPI

System endpoints expose service metadata, liveness and readiness probes, Prometheus telemetry, the OpenAPI 3.1.0 contract document, and the interactive Scalar API reference without requiring authentication.

## Sub-features

- `system-root` returns starter metadata (`name` and `status: "ok"`) at `GET /`.
- `system-health` confirms process liveness at `GET /health`.
- `system-ready` confirms PostgreSQL 17 connectivity (and optional Redis status) at `GET /ready`.
- `system-metrics` renders Prometheus scrape text at `GET /metrics`.
- `system-openapi` serves the OpenAPI `3.1.0` specification with security schemes and module routes at `GET /doc`.
- `system-reference` serves the interactive Scalar API reference HTML at `GET /reference`.

## How to get to it (user POV)

- `GET /` — API root metadata.
- `GET /health` — liveness probe.
- `GET /ready` — readiness probe with dependency check details.
- `GET /metrics` — Prometheus exposition format metrics.
- `GET /doc` — OpenAPI `3.1.0` JSON contract.
- `GET /reference` — Scalar interactive documentation page.

## Driving it with verify.sh

Preconditions:

- Verification instance is running via `.agents/skills/verify-hono-open-api/scripts/verify.sh launch`.
- `.agents/skills/verify-hono-open-api/scripts/verify.sh doctor` exits `0`.

- **Run full system drive.** Execute `.agents/skills/verify-hono-open-api/scripts/verify.sh drive system`. Exit code `0` and a `PASS` row appear in `${EVIDENCE_DIR}/summary.tsv`.
- **Verify metadata & probes.** The drive calls `GET /`, `GET /health`, and `GET /ready`. All return HTTP `200`; `/ready` reports `status: "ok"` and `checks.db.status: "ok"`.
- **Verify Prometheus metrics.** The drive calls `GET /metrics`. Response is HTTP `200` with `http_requests_total` recorded for the live server.
- **Verify OpenAPI 3.1.0 contract.** The drive calls `GET /doc`. Response is HTTP `200` with `openapi: "3.1.0"`, `components.securitySchemes.bearerAuth`, `components.securitySchemes.cookieAuth`, and routes for system, auth, tasks, and files.
- **Verify Scalar reference.** The drive calls `GET /reference`. Response is HTTP `200` with `text/html` content.
- **Proof.** Inspect `${EVIDENCE_DIR}/system-<timestamp>/` for `root.json`, `health.json`, `ready.json`, `metrics.txt`, `openapi.json`, `reference.headers.txt`, and `result.json`.

## Gotchas

- `GET /metrics` is intentionally excluded from the `/doc` OpenAPI schema; check it directly rather than looking for `/metrics` inside `openapi.json`.
- When Redis is not configured (the default isolated verification run), `checks.redis.status` is `"skipped"` while overall `/ready` status remains `"ok"`.
- If a developer `.env` sets `METRICS_TOKEN`, `verify.sh launch` explicitly clears `METRICS_TOKEN` for the verification process so `/metrics` remains directly scrapeable during the harness run.
