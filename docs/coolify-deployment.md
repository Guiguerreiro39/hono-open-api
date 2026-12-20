# Coolify deployment runbook

Production deployment guide for running `hono-open-api-starter` on [Coolify](https://coolify.io/) with managed PostgreSQL 17, Redis, S3-compatible object storage, conditional admin seeding, and opt-in GitHub Actions release deploys.

## Topology overview

[docker-compose.coolify.yml](../docker-compose.coolify.yml) defines three services over a private `internal` bridge network:

1. **`migrate` (one-shot init service).** Runs `node dist/src/infra/db/migrate.js && node dist/src/infra/db/seed.js --if-configured` before `api` or `worker` start, exits with code `0`, and sets `exclude_from_hc: true` so Coolify ignores the exited init container when computing stack health.
2. **`api` (HTTP + SSE server).** Waits for `migrate` (`service_completed_successfully`), exposes internal container port `9999` (no host port binding so Coolify's reverse proxy handles TLS and zero-downtime rolling cutover), enables `TRUST_PROXY=true`, probes `GET /ready` for health checks, and uses `stop_grace_period: 15s` with `SHUTDOWN_DRAIN_DELAY_MS=2000` + `SHUTDOWN_TIMEOUT_MS=10000`.
3. **`worker` (BullMQ job processor).** Waits for `migrate` (`service_completed_successfully`), runs `node dist/src/worker.js` with `WORKER_METRICS_PORT=9091`, probes `GET /health` on `9091`, and drains active jobs within `stop_grace_period: 15s`.

Backing services (managed PostgreSQL 17 with scheduled S3 backups, Redis 7, and an S3-compatible bucket such as AWS S3, Cloudflare R2, or RustFS) are provisioned outside the application Compose stack and wired via Coolify environment variables.

## 1. Provision backing services in Coolify

1. **PostgreSQL 17:** Create a PostgreSQL 17 database resource in Coolify, enable scheduled backups to S3, and copy its internal connection string into `DATABASE_URL`.
2. **Redis:** Create a Redis 7 resource (with AOF persistence enabled) and copy its connection string into `REDIS_URL`.
3. **Object storage:** Provision an S3-compatible bucket and configure `S3_BUCKET`, `S3_REGION`, and (for non-AWS providers) `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and `S3_FORCE_PATH_STYLE`.

## 2. Create the Coolify Docker Compose application

1. In Coolify, add a new **Docker Compose** resource pointing at this repository with Compose location set to `docker-compose.coolify.yml`.
2. Assign your public API domain (for example `https://api.example.com`) to the `api` service on port `9999`. Do not assign a public domain to `worker` or `migrate`.
3. Configure the required environment variables in Coolify:

| Variable              | Required | Example / notes                                                             |
| --------------------- | -------- | --------------------------------------------------------------------------- |
| `APP_IMAGE`           | Yes      | `ghcr.io/<owner>/<repo>:latest` (or a pinned semver tag such as `:1.1.0`)   |
| `DATABASE_URL`        | Yes      | `postgresql://<user>:<pass>@<postgres-host>:5432/<db>`                      |
| `REDIS_URL`           | Yes      | `redis://:<pass>@<redis-host>:6379`                                         |
| `BETTER_AUTH_SECRET`  | Yes      | Random secret `>= 32` characters (never `"secret"`)                         |
| `BETTER_AUTH_URL`     | Yes      | Public origin assigned to `api` (e.g. `https://api.example.com`)            |
| `S3_BUCKET`           | Yes      | Production bucket name                                                      |
| `CORS_ORIGINS`        | Optional | Comma-separated allowed frontend origins (e.g. `https://app.example.com`)   |
| `METRICS_TOKEN`       | Optional | Bearer token protecting `/metrics` when scraping from outside the VPC       |
| `SEED_ADMIN_EMAIL`    | Optional | Initial admin email for `seed.js --if-configured` (must pair with password) |
| `SEED_ADMIN_PASSWORD` | Optional | Initial admin password (`>= 8` chars; must pair with `SEED_ADMIN_EMAIL`)    |

## 3. Production-safe admin seeding (`--if-configured`)

The `migrate` service runs:

```sh
node dist/src/infra/db/migrate.js && node dist/src/infra/db/seed.js --if-configured
```

`seed.js --if-configured` behaves safely across both initial bootstrap and routine production rollouts:

- **Both `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` unset:** Logs `Skipping database seed` and exits `0` without touching the database.
- **Only one variable set:** Fails fast with exit code `1` so partial misconfiguration cannot silently skip or create broken state.
- **Both variables set:** Idempotently creates the configured `admin` user (with `emailVerified: true`) in `NODE_ENV=production` without requiring `--force`, never creates default development accounts (`admin@example.com` / `user@example.com`), and skips cleanly if that email already exists.
- **`SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` are scoped to `migrate` only** in `docker-compose.coolify.yml`, keeping initial bootstrap credentials out of the long-lived `api` and `worker` containers. Once the admin account is created, you may remove both variables from Coolify.

Running `pnpm db:seed` (or `node dist/src/infra/db/seed.js`) **without** `--if-configured` preserves the existing behavior: it seeds the default dev/test accounts outside production and refuses to run in `NODE_ENV=production` unless `--force` is passed.

## 4. Enable opt-in automated deploys after Release

[.github/workflows/release.yml](../.github/workflows/release.yml) chains [.github/workflows/deploy-coolify.yml](../.github/workflows/deploy-coolify.yml) immediately after `publish-container` pushes and attests a new multi-arch GHCR image.

To opt in, add two repository (or environment) secrets in GitHub Settings → Secrets and variables → Actions:

1. **`COOLIFY_WEBHOOK_URL`**: The Coolify application deploy webhook URL (from Coolify → Resource → Webhooks, e.g. `https://coolify.example.com/api/v1/deploy?uuid=<resource-uuid>`).
2. **`COOLIFY_TOKEN`**: A Coolify API token with deploy permission (sent as `Authorization: Bearer <token>`).

Behavior:

- **Both secrets unset:** The workflow emits a GitHub Actions `::notice::` and exits `0`, so forks and repositories not using Coolify never see red Release runs.
- **Only one secret set:** Fails fast (exit code `1` with `::error::`) so partial misconfiguration cannot silently skip a deploy.
- **Both secrets configured:** Sends an authenticated `POST` request to `COOLIFY_WEBHOOK_URL` and fails loudly (exit code `1` with `::error::`) on any non-2xx HTTP response.
- **Manual redeploy:** Run **Actions → Deploy to Coolify → Run workflow** (`workflow_dispatch`) and optionally toggle `force: true` to set `force=true` on the Coolify webhook URL for a clean rebuild/redeploy.

## Local Compose syntax validation

Coolify parses and strips its `exclude_from_hc: true` directive before calling Docker Compose. Validate `docker-compose.coolify.yml` locally (matching the CI `docker` job) with:

```sh
APP_IMAGE=ghcr.io/example/hono-open-api:latest \
DATABASE_URL=postgresql://app:secret@postgres:5432/app \
REDIS_URL=redis://redis:6379 \
BETTER_AUTH_SECRET=local-validation-secret-at-least-32-chars \
BETTER_AUTH_URL=https://api.example.com \
S3_BUCKET=app-uploads \
sh -c "grep -v '^[[:space:]]*exclude_from_hc:' docker-compose.coolify.yml | docker compose -f - config --quiet"
```
