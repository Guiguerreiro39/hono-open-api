---
name: verify-hono-open-api
description: "Runtime Verification Harness for hono-open-api (HTTP API, OpenAPI 3.1, Better Auth RBAC, SSE live queries, and signed local storage) backed by an isolated ephemeral PostgreSQL 17 container. Use before opening a PR, finalizing an integration branch, or proving live end-to-end backend behavior."
---

# Verify `hono-open-api`

Scripted runtime **Verification Harness** for the `hono-open-api` HTTP API. It launches an isolated API instance against a disposable PostgreSQL 17 container (or an explicit `VERIFY_DATABASE_URL`), runs committed Drizzle SQL migrations and development seeding, executes end-to-end user journeys via HTTP/SSE, captures timestamped proof artifacts, and tears down only the processes and container it started.

Read [features/README.md](./features/README.md) before driving features so every mapped entry point and precondition is covered.

## Launch

Start an isolated verification instance from the repository root:

```bash
.agents/skills/verify-hono-open-api/scripts/verify.sh launch
```

What `launch` does:

- Refuses to start if `VERIFY_PORT` (default `9999`) is already listening or if a prior verification run still has an active PID recorded in `VERIFY_STATE_DIR`. Never double-drives an existing dev server.
- Boots an ephemeral `postgres:17-alpine` container bound to `127.0.0.1` on an ephemeral host port (or `VERIFY_PG_PORT` if set). To point at an existing disposable PostgreSQL 17 database instead of Docker, set `VERIFY_DATABASE_URL`.
- Waits for `pg_isready`, runs `pnpm db:migrate` against committed SQL migrations in `src/infra/db/migrations/`, and seeds the default accounts (`admin@example.com` / `AdminPassword123!`, `user@example.com` / `UserPassword123!`) via `pnpm db:seed`.
- Configures isolated runtime storage (`STORAGE_DRIVER=local` pointing at a private temporary directory inside `VERIFY_STATE_DIR/storage`, never dirtying `./.storage/`).
- Spawns `tsx src/index.ts` in its own detached session/process group (`SERVER_PGID = SERVER_PID`) with stdout/stderr logged to `${VERIFY_STATE_DIR}/server.log`.
- Polls `GET http://127.0.0.1:${VERIFY_PORT}/ready` until HTTP `200` with `status === "ok"` and `checks.db.status === "ok"`. If the server crashes or times out (`VERIFY_READY_TIMEOUT_SEC`, default `45`), `launch` prints the tail of `server.log` and tears down the spawned process group and container so no orphans remain.

## Doctor

Run the strictly read-only health check before driving or whenever anything looks off:

```bash
.agents/skills/verify-hono-open-api/scripts/verify.sh doctor
```

`doctor` mutates nothing. It verifies:

- `${VERIFY_STATE_DIR}/state.env` exists and the recorded `SERVER_PID` / `SERVER_PGID` is alive.
- The recorded ephemeral PostgreSQL container (if launched by the harness) is running.
- `GET /health` returns HTTP `200` (`status === "ok"`).
- `GET /ready` returns HTTP `200` (`status === "ok"`, `checks.db.status === "ok"`).

## Drive

Drive one mapped feature or the entire suite:

```bash
.agents/skills/verify-hono-open-api/scripts/verify.sh drive system
.agents/skills/verify-hono-open-api/scripts/verify.sh drive auth
.agents/skills/verify-hono-open-api/scripts/verify.sh drive tasks
.agents/skills/verify-hono-open-api/scripts/verify.sh drive files
.agents/skills/verify-hono-open-api/scripts/verify.sh drive all
```

Each feature recipe is documented in [features/README.md](./features/README.md):

- [System probes, metrics & OpenAPI](./features/system.md): `/`, `/health`, `/ready`, `/metrics`, `/doc` (OpenAPI `3.1.0`), and `/reference`.
- [Auth & RBAC isolation](./features/auth.md): sign-up, invalid sign-in rejection, cookie-backed session auth, `/api/v1/me` profile update + read-back, empty `PATCH {}` `422`, foreign-ID `404`, non-admin `scope=all` `403`, and admin `:any` bypass `200`.
- [Tasks CRUD, keyset pagination & live SSE](./features/tasks.md): `POST`/`GET`/`PATCH`/`DELETE /api/v1/tasks`, empty `PATCH {}` `422`, `base64url` keyset pagination (`limit` + `cursor`), and realtime `init` + `update` SSE frames over `GET /api/v1/tasks/live`.
- [Presigned file upload, download & deletion](./features/files.md): `POST /api/v1/files/presign`, signed `PUT /_storage/object`, `POST /api/v1/files/:id/complete`, `GET /api/v1/files`, signed URL download + authenticated proxy download byte-for-byte verification, and `DELETE /api/v1/files/:id` storage cleanup verification.

## Evidence

Proof artifacts are written outside `VERIFY_STATE_DIR` so they survive `cleanup`:

- Evidence root: `${VERIFY_EVIDENCE_ROOT:-${TMPDIR:-/tmp}/verify-hono-open-api-evidence}`
- Per-run bundle: `${VERIFY_EVIDENCE_ROOT}/${RUN_ID}/`
  - `launch.json`: non-secret launch metadata (base URL, port, run ID, storage mode, timestamp).
  - `summary.tsv`: append-only tab-separated table (`timestamp`, `feature`, `status`, `checks`, `evidence_path`).
  - `<feature>-<timestamp>/`: captured JSON responses, Prometheus metrics text, OpenAPI `3.1.0` JSON, SSE event transcript (`sse-stream.txt`), downloaded file bytes, and per-feature `result.json`.

Proof and privacy standards:

- Every drive exercises the real HTTP/SSE endpoints backed by PostgreSQL 17 and local signed storage — never internal setters or test-only hooks.
- Mutations are confirmed with a read-back query (and cleanup assertions confirm `404` after deletion).
- Cookie jars live exclusively under `${VERIFY_STATE_DIR}/cookies/` (`chmod 700`). Session cookies, `Authorization` headers, database passwords, and raw Better Auth session tokens are redacted and never written into evidence files.

## Cleanup

Tear down the verification run cleanly:

```bash
.agents/skills/verify-hono-open-api/scripts/verify.sh cleanup
```

What `cleanup` does:

- Terminates **only** the recorded `SERVER_PGID` (`kill -TERM -- -${SERVER_PGID}`, waiting up to 5 seconds before escalating to `kill -KILL -- -${SERVER_PGID}`). Never kills by process name (`pkill`/`killall`).
- Stops and removes only the recorded ephemeral PostgreSQL container (`docker rm -f -v`).
- Deletes `${VERIFY_STATE_DIR}` (removing `state.env`, private cookie jars, `server.log`, and temporary uploaded storage objects).
- **Preserves** `${EVIDENCE_DIR}` intact and prints its path so proof artifacts remain auditable after teardown.

## Helpers

| Helper | Path | Invocation |
| --- | --- | --- |
| Main harness CLI | `.agents/skills/verify-hono-open-api/scripts/verify.sh` | `verify.sh <launch\|doctor\|drive <system\|auth\|tasks\|files\|all>\|cleanup\|help>` |

Configurable environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `VERIFY_HOST` | `127.0.0.1` | Bind/probe hostname for the verification API |
| `VERIFY_PORT` | `9999` | Target HTTP port (must be unused before `launch`) |
| `VERIFY_DATABASE_URL` | _(unset — boots Docker PG 17)_ | Optional external disposable PostgreSQL 17 URL |
| `VERIFY_PG_IMAGE` | `postgres:17-alpine` | Docker image for the ephemeral PostgreSQL container |
| `VERIFY_PG_PORT` | _(unset — Docker ephemeral port)_ | Optional fixed host port on `127.0.0.1` for PostgreSQL |
| `VERIFY_STATE_DIR` | `${TMPDIR:-/tmp}/verify-hono-open-api-state-${VERIFY_PORT}` | Private `0700` state directory (PID/PGID, cookies, logs, temp storage) |
| `VERIFY_EVIDENCE_ROOT` | `${TMPDIR:-/tmp}/verify-hono-open-api-evidence` | Persistent evidence root preserved across `cleanup` |
| `VERIFY_READY_TIMEOUT_SEC` | `45` | Seconds `launch` waits for `/ready` before failing and cleaning up |
| `VERIFY_RATE_LIMIT_ENABLED` | `true` | Toggle rate limiting for the launched verification server |
