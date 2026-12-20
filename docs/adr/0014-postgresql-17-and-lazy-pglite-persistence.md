---
status: accepted
---

# PostgreSQL 17 and lazy-proxied PGlite persistence

We cut `hono-open-api`'s persistence layer over from libSQL/SQLite to PostgreSQL 17 (`pg` + `drizzle-orm/node-postgres`) for production, Docker Compose, and local development, paired with a dev-only, dynamically loaded, lazy-proxied `@electric-sql/pglite` (PostgreSQL 17) adapter selected automatically whenever `DATABASE_URL` is `:memory:`. This decision supersedes [ADR-0003](./0003-database-portability-and-migrations.md) and amends [ADR-0011](./0011-testing-strategy-and-contract-suites.md) and [ADR-0012](./0012-ci-containerization-and-compose.md).

## Considered Options

- **Keep libSQL/SQLite as the default persistence layer (ADR-0003)**: Rejected because production deployments targeting managed PostgreSQL 17 repeatedly required a clean-slate dialect rewrite, real SQL transaction support, and Docker Compose/volume rework.
- **Maintain dual SQLite and PostgreSQL schemas simultaneously**: Rejected because `drizzle-orm` cannot union `sqliteTable` and `pgTable` query builders without breaking strict type inference and creating dual-migration drift.
- **Statically import `drizzle-orm/pglite` or eagerly instantiate `new PGlite()` inside `createDb(env)`**: Rejected because `drizzle-orm/pglite` statically imports dev-only `@electric-sql/pglite` (breaking `pnpm install --prod` containers), and eager WebAssembly initialization hangs lifecycle tests that construct and close a `Container` under `vi.useFakeTimers()`.
- **Require Docker PostgreSQL for every `pnpm test` unit run**: Rejected because parallel Vitest unit suites must stay zero-Docker and isolated per test while still executing real PostgreSQL SQL, constraints, and committed migrations.

## Consequences

- `src/infra/db/client.ts` uses `pg.Pool` (`drizzle-orm/node-postgres`) for `postgres://` and `postgresql://` URLs and loads `@electric-sql/pglite` + `drizzle-orm/pglite` dynamically via `createRequire(import.meta.url)` only when `DATABASE_URL === ":memory:"`, throwing a clear error if `:memory:` is requested in a production install where devDependencies are omitted.
- `:memory:` connections wrap `PGlite` behind a lazy proxy (with a per-worker `WeakMap`-keyed `loadDataDir` clean snapshot cache) that defers WebAssembly initialization until the first `query`/`exec`/`transaction` call and sets `client.closed = true` synchronously in `close()`, so fake-timer lifecycle tests and unawaited `close()` calls never hang.
- `src/infra/db/helpers.ts` and `src/infra/db/schema/{auth,tasks,files}.ts` use idiomatic `pgTable` types: text UUIDv4 primary keys, native `boolean`, text enums, and `timestamp({ withTimezone: true, precision: 3 })` (`timestamptz(3)`) so database timestamps match JavaScript millisecond keyset pagination cursors (`decodeTimestampCursor`).
- Multi-step writes (such as `AuthPort.pruneExpired` in `src/infra/auth/index.ts`) use real `db.transaction()`, `createBetterAuth` switches `drizzleAdapter` to `provider: "pg"`, `src/infra/db/migrate.ts` uses `drizzle-orm/node-postgres/migrator` across both `pg.Pool` and PGlite, `src/infra/db/errors.ts` maps PostgreSQL constraint codes (`23505`, `23503`, `23502`, `23514`), and `src/infra/db/migrations/` starts from a clean PostgreSQL baseline verified by `pnpm db:generate`.
- `@libsql/client`, `DATABASE_AUTH_TOKEN`, SQLite `PRAGMA` wrappers, Compose `db_data:/data`, and `Dockerfile` `/data` are retired; `docker-compose.yml` adds a `postgres:17-alpine` service with `pg_isready` health checks shared by `migrate`, `api`, `worker`, and `.github/workflows/ci.yml`'s `integration` job (`tests/integration/db.integration.test.ts`).
