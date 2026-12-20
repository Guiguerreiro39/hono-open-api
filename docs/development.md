# Development guide

Onboarding workflows, Drizzle and PostgreSQL migrations, new `Feature Module` checklist, testing commands, SSE client recipes, environment variable reference, and the Release workflow for `hono-open-api-starter`.

## Tooling setup

The repository targets Node.js `>= 24` and pins `pnpm@10.19.0` in [package.json](../package.json). Enable Corepack once before installing dependencies:

```sh
corepack enable
corepack prepare pnpm@10.19.0 --activate
pnpm install
```

## Three local development modes

### 1. Host Node with PostgreSQL 17 (in-memory fallbacks for Redis/S3)

When `REDIS_URL` and `S3_BUCKET` are unset, `createContainer` selects `MemoryCacheAdapter`, `MemoryRateLimiterAdapter`, `MemoryQueueAdapter` (`mode: "auto"` microtask execution in `development`), `MemoryPubSubAdapter`, and `LocalStorageAdapter` (`./.storage`). Start PostgreSQL 17 via Compose (or point `DATABASE_URL` at an existing PostgreSQL 17 instance):

```sh
cp .env.example .env
docker compose up -d --wait postgres
pnpm db:migrate
pnpm db:seed   # optional: creates admin@example.com and user@example.com
pnpm dev
```

Run `pnpm dev:worker` in a second shell if you want a separate worker process, or set `WORKER_EMBEDDED=true` in `.env` to drain jobs inside the API process.

### 2. Hybrid Compose infra plus host Node

Start PostgreSQL 17, Redis, and RustFS S3 in Docker while running the API and worker on your host with hot reload:

```sh
docker compose up -d --wait postgres redis s3 s3-init
```

Merge the backing-service variables from [.env.integration.example](../.env.integration.example) into `.env` (`DATABASE_URL=postgresql://app:app@localhost:5432/app`, `REDIS_URL=redis://localhost:6379`, `STORAGE_DRIVER=s3`, `S3_BUCKET=app-uploads`, `S3_ENDPOINT=http://localhost:9000`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`, `S3_ACCESS_KEY_ID=rustfsadmin`, `S3_SECRET_ACCESS_KEY=rustfsadmin`, `S3_FORCE_PATH_STYLE=true`), then run:

```sh
pnpm db:migrate
pnpm dev
pnpm dev:worker
```

### 3. Full Docker Compose stack

Run `postgres` (PostgreSQL 17), `redis`, RustFS `s3`, `s3-init`, one-shot `migrate`, `api` (`:9999`), and `worker` (`:9091`) in containers:

```sh
docker compose up --build -d --wait
```

Include Prometheus (`http://localhost:9090`) and Grafana (`http://localhost:3001`) with the `observability` profile:

```sh
docker compose --profile observability up --build -d --wait
```

RustFS exposes its web console on `http://localhost:9001` (`rustfsadmin` / `rustfsadmin` by default). Stop services with `docker compose down` (add `-v` to wipe volumes).

## Drizzle PostgreSQL 17 and PGlite workflow

Schema files live in `src/infra/db/schema/` (`pgTable`, `casing: "snake_case"`, `timestamptz(3)`, native `boolean`, text UUIDv4 primary keys) and SQL migrations live in `src/infra/db/migrations/` ([ADR-0014](./adr/0014-postgresql-17-and-lazy-pglite-persistence.md)).

1. Edit or add tables in `src/infra/db/schema/` using `uuidPk()` and `timestamps()` from `src/infra/db/helpers.ts`.
2. Generate committed SQL migrations: `pnpm db:generate`.
3. Apply migrations to `DATABASE_URL`: `pnpm db:migrate`.
4. Seed default dev accounts (`admin@example.com` / `AdminPassword123!` and `user@example.com` / `UserPassword123!`): `pnpm db:seed`. In `NODE_ENV=production`, `src/infra/db/seed.ts` refuses to run unless `--force` is passed (`pnpm db:seed -- --force`). For repeatable production rollouts, use conditional seeding (`pnpm db:seed -- --if-configured`) with optional `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` (skips cleanly when both are unset, fails loudly if only one is set, and idempotently creates the configured admin without `--force`).

At runtime, `createDb(env)` uses `pg.Pool` (`drizzle-orm/node-postgres`) for `postgres://` and `postgresql://` URLs. In `NODE_ENV=test` (when `DATABASE_URL=:memory:`), `createDb(env)` dynamically loads dev-only `@electric-sql/pglite` behind a lazy proxy so unit tests run real PostgreSQL 17 SQL and migrations without Docker and without hanging under `vi.useFakeTimers()`. Production builds (`pnpm install --prod`) omit `@electric-sql/pglite`, so requesting `:memory:` in production fails fast with an explicit error.

## New Feature Module checklist

Use `src/modules/tasks/` and `src/modules/files/` as templates when adding `src/modules/<feature>/`:

1. Define pure `@hono/zod-openapi` DTOs in `<feature>.schema.ts` (use `z.uuid()`, `z.iso.datetime()`, `createPaginatedResponseSchema`, and `z.instanceof(File).openapi({ type: "string", format: "binary" })` for file fields).
2. Define domain interfaces and the repository `Port` in `<feature>.repository.ts` without Drizzle imports.
3. Implement orchestration in `<feature>.service.ts` accepting narrowed `PlatformDeps` fields plus `<Feature>Repository`. Enforce ownership and `:any` bypass permissions via `AuthPort.hasPermission`, returning `NotFoundError` (`404`) on foreign IDs for non-privileged callers.
4. Declare OpenAPI routes in `<feature>.routes.ts` using `createRoute`, `AUTH_SECURITY` from `src/core/openapi.ts`, and `createErrorResponses(...)`.
5. Implement handlers in `<feature>.handlers.ts` using `AppRouteHandler<typeof route>`.
6. Assemble `create<Feature>Module(deps)` in `<feature>.index.ts`, wrapping `.use(...)` chains with `$()` and attaching `requireAuth(deps.auth)` and `requirePermission(...)`.
7. Add any module RBAC resources and actions to `RBAC_STATEMENTS` and `ROLE_STATEMENTS` in `src/core/auth/permissions.ts`.
8. If the module schedules or processes background jobs, define typed jobs with `defineJob` in `<feature>.jobs.ts` and wire them into `registerModuleJobs` and `registerModuleSchedules` in `src/worker.ts`.
9. Add the Drizzle table in `src/infra/db/schema/<feature>.ts`, export it in `src/infra/db/schema/index.ts`, implement `src/infra/db/repositories/drizzle-<feature>.repository.ts`, and run `pnpm db:generate && pnpm db:migrate`.
10. Mount the module under `/api/v1` in `src/app.ts` and expose the repository on `Container` in `src/infra/container.ts`.
11. Add a repository `Contract Suite` in `tests/contracts/` and behavioral tests in `<feature>.test.ts` using `createTestApp` from `tests/helpers/test-app.ts`.

## Testing and verification

| Command                 | Scope                                                               | Notes                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `pnpm test`             | Unit project (`src/**/*.test.ts`)                                   | Runs in parallel (`fileParallelism: true`) with isolated `:memory:` PGlite + `migrateDatabase` and zero Docker services |
| `pnpm test:watch`       | Unit project in watch mode                                          | Re-runs unit specs on edit                                                                                              |
| `pnpm test:coverage`    | Unit project with V8 coverage                                       | Writes `text` and `lcov` reports                                                                                        |
| `pnpm test:integration` | Integration project (`tests/integration/**/*.integration.test.ts`)  | Fails loudly if Compose `postgres`, `redis`, `s3`, or `s3-init` is unavailable (`tests/integration/env.ts`)             |
| `pnpm typecheck`        | TypeScript check (`tsc --noEmit`)                                   | Verifies strict types including `AppType` RPC inference                                                                 |
| `pnpm lint`             | ESLint (`eslint .`)                                                 | Enforces formatting, sorted imports, `no-process-env`, and kebab-case filenames                                         |
| `pnpm build`            | Production build (`tsconfig.build.json`)                            | Emits `dist/` excluding `*.test.ts`                                                                                     |
| `pnpm openapi:dump`     | Port-free OpenAPI **Contract Dump** (`src/scripts/openapi-dump.ts`) | Boots `createApp` with inert stub `Adapter`s and prints OpenAPI 3.1.0 JSON to stdout without DB, Redis, S3, or ports    |

Key testing utilities and patterns ([ADR-0011](./adr/0011-testing-strategy-and-contract-suites.md), [ADR-0014](./adr/0014-postgresql-17-and-lazy-pglite-persistence.md)):

- **`createTestApp(overrides?)` (`tests/helpers/test-app.ts`).** Builds the real `createApp(container)` over lazy `:memory:` PGlite, calls `registerModuleJobs(container)`, and returns `{ app, client, container, env, seedUser, seedAdmin, seedBannedUser, cleanup }`.
- **Buffered jobs.** In `NODE_ENV=test`, `MemoryQueueAdapter` buffers enqueued jobs until tests call `await container.queue.drain()`.
- **SSE helper (`tests/helpers/sse.ts`).** `readSseEvents(res, { count, timeoutMs, ignoreEvents })` parses `text/event-stream` responses from `app.request(...)` or live HTTP servers without external dependencies.
- **`Contract Suite`s (`tests/contracts/`).** `defineCacheContract`, `defineRateLimiterContract`, `defineQueueContract`, `definePubSubContract`, `defineStorageContract`, `registerTaskRepositoryContractSuite`, and `registerFileRepositoryContractSuite` verify memory/local adapters in `pnpm test` and Redis/BullMQ/S3 adapters in `pnpm test:integration`.
- **Migration drift check.** CI runs `pnpm db:generate` and asserts `git diff --exit-code src/infra/db/migrations` and no untracked migration files.

## OpenAPI Contract Dump and port-free client sync

Use the **Contract Dump** script (`pnpm openapi:dump`) to export the OpenAPI 3.1.0 specification without starting an HTTP listener, opening a port, or provisioning a database, Redis, or S3 bucket. `src/scripts/openapi-dump.ts` builds the real `createApp` **Composition Root** with `EnvSchema` test defaults, a silent Pino logger, and inert stub **Adapter**s for every `PlatformDeps` **Port** and module repository, then invokes `GET /doc` in-process.

Because `pnpm` prints a command banner to stdout by default, pass `--silent` (`-s`) when piping or redirecting JSON:

```sh
# Inspect formatted OpenAPI 3.1.0 JSON on stdout
pnpm --silent openapi:dump

# Sync a client repository's OpenAPI contract from a sibling checkout (zero running servers)
pnpm --dir ../hono-open-api --silent openapi:dump > openapi.json
```

Client repositories (web or mobile apps running `openapi-typescript`, Orval, Hey API, or similar generators) can call `pnpm --dir <api-repo> --silent openapi:dump` inside their `sync:api` script or CI contract-drift check, including inside sandboxed environments that forbid binding TCP ports. `hono-open-api` intentionally does not commit a duplicate static `openapi.json` file; the `verify` CI job runs `pnpm --silent openapi:dump` on every push and pull request and asserts valid OpenAPI 3.1.0 output containing all registered routes and security schemes.

## SSE client recipes

`GET /api/v1/tasks/live` supports `ListTasksQuerySchema` parameters (`limit`, `cursor`, `scope=all`, `userId=<id>`) and emits four named event types:

- `init`: initial JSON snapshot (`{ data, meta }`) sent with `retry: 3000`.
- `update`: coalesced `{ data, meta }` snapshot emitted after task mutations on `tasks:<userId>` or `tasks:all`.
- `ping`: heartbeat (`{ timestamp }`) emitted every `15_000ms` to keep proxies from closing idle connections.
- `error`: sanitized error envelope (`{ error: { code, message, requestId } }`) if a snapshot refetch fails mid-stream.

Query-string token authentication (`?token=...`) is rejected with `401` to avoid leaking bearer tokens in server logs, proxies, and browser history ([ADR-0008](./adr/0008-realtime-sse-and-pubsub.md)). Use `HttpOnly` session cookies in browsers or `Authorization: Bearer <token>` with `fetch()`.

### Recipe 1: Browser `EventSource` with `HttpOnly` cookies

```ts
export interface TaskDto {
  id: string;
  name: string;
  done: boolean;
  userId: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskListSnapshot {
  data: TaskDto[];
  meta: { nextCursor: string | null; hasMore: boolean };
}

export function subscribeTasksWithCookies(
  baseUrl: string,
  onSnapshot: (snapshot: TaskListSnapshot) => void,
  onStreamError?: (payload: unknown) => void,
): () => void {
  const url = new URL("/api/v1/tasks/live", baseUrl);
  const source = new EventSource(url.toString(), { withCredentials: true });

  const handleSnapshot = (event: MessageEvent<string>) => {
    onSnapshot(JSON.parse(event.data) as TaskListSnapshot);
  };

  source.addEventListener("init", handleSnapshot);
  source.addEventListener("update", handleSnapshot);
  source.addEventListener("ping", () => {
    // Heartbeat acknowledged; connection is healthy.
  });
  source.addEventListener("error", (event) => {
    if (event instanceof MessageEvent && event.data) {
      onStreamError?.(JSON.parse(event.data));
      return;
    }
    // Browser EventSource retries automatically using the server's `retry: 3000` directive.
    onStreamError?.({ type: "transport_error", readyState: source.readyState });
  });

  return () => {
    source.removeEventListener("init", handleSnapshot);
    source.removeEventListener("update", handleSnapshot);
    source.close();
  };
}
```

### Recipe 2: `fetch()` plus `eventsource-parser` with Bearer token and backoff

Native `EventSource` cannot send custom `Authorization` headers. For token-based API clients, use `fetch()` with `eventsource-parser` (`pnpm add eventsource-parser` in your client app) and exponential reconnect backoff:

```ts
import { createParser } from "eventsource-parser";

export interface TaskListSnapshot {
  data: Array<{
    id: string;
    name: string;
    done: boolean;
    userId: string;
    createdAt: string;
    updatedAt: string;
  }>;
  meta: { nextCursor: string | null; hasMore: boolean };
}

export interface SubscribeBearerOptions {
  baseUrl: string;
  token: string;
  signal: AbortSignal;
  onSnapshot: (snapshot: TaskListSnapshot) => void;
  onServerError?: (error: { code: string; message: string; requestId: string }) => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export async function subscribeTasksWithBearer(options: SubscribeBearerOptions): Promise<void> {
  const {
    baseUrl,
    token,
    signal,
    onSnapshot,
    onServerError,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
  } = options;

  let attempt = 0;

  while (!signal.aborted) {
    try {
      const response = await fetch(new URL("/api/v1/tasks/live", baseUrl), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "text/event-stream",
        },
        signal,
      });

      if (!response.ok) {
        // Non-retryable client failures (401/403/422); retry 429/503 with backoff.
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          throw new Error(`SSE auth or request failure: HTTP ${response.status}`);
        }
        throw new Error(`Transient SSE HTTP status: ${response.status}`);
      }

      if (!response.body) {
        throw new Error("SSE response missing readable body");
      }

      attempt = 0;
      const parser = createParser({
        onEvent(event) {
          if (event.event === "init" || event.event === "update") {
            onSnapshot(JSON.parse(event.data) as TaskListSnapshot);
            return;
          }
          if (event.event === "error") {
            const parsed = JSON.parse(event.data) as {
              error: { code: string; message: string; requestId: string };
            };
            onServerError?.(parsed.error);
          }
        },
      });

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        parser.feed(decoder.decode(value, { stream: true }));
      }
    }
    catch (err) {
      if (signal.aborted) {
        return;
      }
      if (err instanceof Error && err.message.startsWith("SSE auth or request failure:")) {
        throw err;
      }
    }

    const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    attempt += 1;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}
```

## Environment variable reference

All 37 environment variables validated by `EnvSchema` in [src/env.ts](../src/env.ts):

### Core and HTTP

| Variable       | Type / values                                                | Default                                                   | Notes                                                    |
| -------------- | ------------------------------------------------------------ | --------------------------------------------------------- | -------------------------------------------------------- |
| `NODE_ENV`     | `development \| test \| production`                          | `development`                                             | Enables strict production checks when `production`       |
| `APP_NAME`     | Non-empty string                                             | `Hono OpenAPI Starter`                                    | Exposed on `GET /`, `/doc`, and Scalar `/reference`      |
| `PORT`         | Integer `0..65535`                                           | `9999`                                                    | API HTTP listening port                                  |
| `LOG_LEVEL`    | `fatal \| error \| warn \| info \| debug \| trace \| silent` | `debug` (`dev`), `silent` (`test`), `info` (`prod`)       | Pino log threshold                                       |
| `CORS_ORIGINS` | Comma-separated `http(s)://` origins or `string[]`           | `["http://localhost:3000"]` (`dev`/`test`), `[]` (`prod`) | Normalized to origin; feeds Better Auth `trustedOrigins` |
| `TRUST_PROXY`  | Boolean (`true/1`, `false/0`)                                | `false`                                                   | Reads `X-Forwarded-For` and `X-Real-IP` when `true`      |

### Database

| Variable              | Type / values                                     | Default                                                                                   | Notes                                                                                    |
| --------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `DATABASE_URL`        | `:memory:` or `postgres://` / `postgresql://` URL | `:memory:` (`test`), `postgresql://app:app@localhost:5432/app` (`dev`), required (`prod`) | Uses `node-postgres` for PostgreSQL URLs and dev-only lazy-proxied PGlite for `:memory:` |
| `SEED_ADMIN_EMAIL`    | Valid email string                                | Unset                                                                                     | Optional initial admin email for `db:seed -- --if-configured` (must pair with password)  |
| `SEED_ADMIN_PASSWORD` | String (`>= 8` chars)                             | Unset                                                                                     | Optional initial admin password for `db:seed -- --if-configured` (must pair with email)  |

### Authentication

| Variable             | Type / values                      | Default                                                   | Notes                                                     |
| -------------------- | ---------------------------------- | --------------------------------------------------------- | --------------------------------------------------------- |
| `BETTER_AUTH_SECRET` | Non-empty string                   | `"secret"` (`dev`/`test`), required (`prod`)              | In `production`, must be `>= 32` chars and not `"secret"` |
| `BETTER_AUTH_URL`    | `http://` or `https://` origin URL | `http://localhost:9999` (`dev`/`test`), required (`prod`) | Base URL for Better Auth and local signed storage URLs    |

### Redis, rate limiting, and SSE

| Variable              | Type / values                 | Default                                 | Notes                                                 |
| --------------------- | ----------------------------- | --------------------------------------- | ----------------------------------------------------- |
| `REDIS_URL`           | `redis://` or `rediss://` URL | Unset (`dev`/`test`), required (`prod`) | Enables Redis cache, rate limit, BullMQ, and PubSub   |
| `CACHE_PREFIX`        | Non-empty string              | `app`                                   | Key prefix for cache, rate limits, BullMQ, and PubSub |
| `RATE_LIMIT_ENABLED`  | Boolean                       | `false` (`test`), `true` (`dev`/`prod`) | Toggles `RateLimiterPort` middlewares                 |
| `MAX_SSE_CONNECTIONS` | Integer `>= 0`                | `1000`                                  | Per-process SSE cap (`0` disables limit)              |

### Worker and process lifecycle

| Variable                     | Type / values    | Default | Notes                                                   |
| ---------------------------- | ---------------- | ------- | ------------------------------------------------------- |
| `WORKER_EMBEDDED`            | Boolean          | `false` | Runs worker inside API process when `true`              |
| `WORKER_CONCURRENCY`         | Positive integer | `5`     | BullMQ worker concurrency                               |
| `WORKER_SHUTDOWN_TIMEOUT_MS` | Positive integer | `10000` | Max wait for `drainWorkerQueue`                         |
| `SHUTDOWN_TIMEOUT_MS`        | Positive integer | `10000` | Hard deadline for `SIGINT`/`SIGTERM` shutdown           |
| `SHUTDOWN_DRAIN_DELAY_MS`    | Integer `>= 0`   | `0`     | Delay after `/ready` turns `503` before closing sockets |

### Observability

| Variable               | Type / values      | Default | Notes                                                             |
| ---------------------- | ------------------ | ------- | ----------------------------------------------------------------- |
| `READINESS_TIMEOUT_MS` | Positive integer   | `2000`  | Timeout per DB/Redis probe on `/ready` and worker `/health`       |
| `METRICS_ENABLED`      | Boolean            | `true`  | `false` uses `NoopMetricsAdapter` and returns `404` on `/metrics` |
| `METRICS_TOKEN`        | Non-empty string   | Unset   | When set, `/metrics` requires `Authorization: Bearer <token>`     |
| `WORKER_METRICS_PORT`  | Integer `0..65535` | Unset   | Starts worker `/health` and `/metrics` HTTP server when set       |

### Object storage and S3

| Variable                              | Type / values               | Default                                                              | Notes                                                                          |
| ------------------------------------- | --------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `STORAGE_DRIVER`                      | `memory \| local \| s3`     | `memory` (`test`), `s3` (`prod` or if `S3_BUCKET` set), else `local` | Selects `StoragePort` adapter                                                  |
| `STORAGE_LOCAL_DIR`                   | Non-empty path              | `./.storage`                                                         | Root directory for `LocalStorageAdapter`                                       |
| `STORAGE_MAX_FILE_SIZE_BYTES`         | Positive integer            | `10485760` (`10 MB`)                                                 | Max size for `POST /api/v1/files` multipart uploads                            |
| `STORAGE_PRESIGN_MAX_FILE_SIZE_BYTES` | Positive integer            | `104857600` (`100 MB`)                                               | Max size for presigned uploads                                                 |
| `STORAGE_PRESIGN_EXPIRES_SECONDS`     | Positive integer            | `900` (`15 min`)                                                     | Expiration for presigned PUT and GET URLs                                      |
| `STORAGE_SIGNING_SECRET`              | Non-empty string            | Falls back to `BETTER_AUTH_SECRET`                                   | HMAC-SHA256 secret for `/_storage/*` signed URLs                               |
| `S3_BUCKET`                           | Non-empty string            | Unset                                                                | Required when `STORAGE_DRIVER` is `s3`                                         |
| `S3_REGION`                           | Non-empty string            | `us-east-1`                                                          | AWS S3 / RustFS region                                                         |
| `S3_ENDPOINT`                         | `http://` or `https://` URL | Unset                                                                | Internal S3-compatible endpoint (e.g. `http://s3:9000`)                        |
| `S3_PUBLIC_ENDPOINT`                  | `http://` or `https://` URL | Unset                                                                | Browser-reachable origin for presigned S3 URLs                                 |
| `S3_ACCESS_KEY_ID`                    | Non-empty string            | Unset                                                                | Optional static key (must pair with `S3_SECRET_ACCESS_KEY`; omit for IAM/IRSA) |
| `S3_SECRET_ACCESS_KEY`                | Non-empty string            | Unset                                                                | Optional static secret (must pair with `S3_ACCESS_KEY_ID`)                     |
| `S3_FORCE_PATH_STYLE`                 | Boolean                     | `false`                                                              | Enables path-style S3 addressing for RustFS/MinIO                              |

## Releases and git governance (ADR-0013)

A **Release** is a published semver of this template: the version, its notes, and one container image. A **Release PR** proposes the next Release and waits for a human to merge it.

### Commits and local hooks

[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) apply locally and on pull request titles. `pnpm install` runs the `prepare` script, which installs Lefthook when `.git` is present.

- `pre-commit` runs `eslint --fix` on staged JS and TS files and re-stages the fixes.
- `commit-msg` runs Commitlint (`commitlint.config.mjs`). Types are `feat`, `fix`, `perf`, `refactor`, `docs`, `style`, `test`, `build`, `ci`, `chore`, and `revert`. The subject starts with a lowercase letter. The header is at most 100 characters.
- `pre-push` runs `scripts/check-branch-push.sh`, which blocks a direct push to `main` or `master`.

Repository admins can bypass the local push guard:

```bash
ALLOW_DIRECT_MAIN_PUSH=1 git push
```

### Pull request titles

`.github/workflows/pr-title.yml` checks the same types and lowercase subject. Squash-merge so the pull request title is the commit that lands on `master`. That commit is what the next Release reads. `feat` bumps the minor, `fix` bumps the patch, and a breaking change bumps the major. Other types show up as notes on a Release that one of those commits already opened. `chore` stays out of `CHANGELOG.md`.

### Default-branch ruleset

`docs/github-ruleset.json` targets the repository default branch. It blocks deletion and force-pushes, requires a pull request with zero approving reviews and resolved review threads, and requires the `verify`, `integration`, `docker`, and `Lint PR Title (Conventional Commits)` checks. Repository admins can bypass it. The ruleset does not lock the merge method.

Apply it with the GitHub CLI authenticated (`gh auth login`):

```bash
pnpm setup:ruleset --dry-run
pnpm setup:ruleset
```

### Release-Please

A push to `master` or `main` runs `.github/workflows/release.yml`. Release-Please opens or updates one Release PR, titled `chore(master): release X.Y.Z` while the default branch is `master`. The manifest in `.release-please-manifest.json` starts at `1.0.0`, matching `package.json`.

Merging the Release PR tags `vX.Y.Z`, opens the GitHub Release, and publishes one multi-arch image (`linux/amd64`, `linux/arm64`) to `ghcr.io/<owner>/<repo>` with tags `X.Y.Z`, `X.Y`, `latest`, and `sha-<short>`, plus SLSA build provenance. After image publication succeeds, `release.yml` calls the opt-in reusable `.github/workflows/deploy-coolify.yml` workflow (which skips cleanly with a notice when `COOLIFY_WEBHOOK_URL` and `COOLIFY_TOKEN` secrets are unset). See the [Coolify deployment runbook](./coolify-deployment.md) for production Compose and webhook setup. The CI `docker` job still only smoke-builds. The package is `"private": true`, so this pipeline does not publish to npm.

### Renovate

`renovate.json5` groups Hono, Drizzle, AWS SDK, and the lint and commit tools into `chore(deps)` pull requests, and automerges devDependency minor and patch updates when CI passes. Install the Renovate GitHub App on the repository before those settings take effect.
