# Coding Standards

Human-judgement backend engineering standards for `hono-open-api`.

Automated tooling (`tsc`, `eslint`, Vitest, Drizzle migration drift checks) enforces syntax, formatting, types, and layer imports. This checklist covers the invariants that linters cannot mechanically verify—apply it during `code-review`, PR review, and adversarial `/interrogate` audits.

## 1. Persisted-JSON read/write schema evolution

Any JSON serialized across process boundaries or stored durably—database JSON/JSONB columns, pagination cursors (`{ v, id }`), cache values (`CachePort`), `QueuePort` job payloads, and `PubSubPort` event envelopes—is a versioned contract shared by old and new replicas during rolling deploys.

- **Expand before contract**: when evolving a persisted JSON shape, ship readers that accept both the legacy (`N - 1`) and new (`N`) formats before writers emit `N`, and wait until legacy records have drained or migrated before removing fallback parsing.
- **Explicit schema versions or strict defaults**: tag versioned payloads (for example, `v` or `schemaVersion`) or validate reads through Zod schemas with explicit defaults/transforms rather than blind `JSON.parse(...) as T` type assertions.
- **Corrupt or unknown shapes fail cleanly**: reject malformed client-supplied cursors with `400`/`422` `AppError`s, treat incompatible cache entries as cache misses (re-loading from the source of truth), and dead-letter or fail unparseable queue payloads with structured diagnostics instead of crashing the process.

## 2. Bounded concurrency and cancellation

Unbounded fan-out and ignored cancellation signals cause memory spikes, pool exhaustion, and state mutations after a client disconnects or the process begins draining.

- **Cap fan-out explicitly**: never run unbounded `Promise.all(items.map(...))` over database rows, storage keys, or user-supplied arrays. Enforce explicit page/batch limits and bounded concurrency when iterating external I/O (`StoragePort`, HTTP calls, queue batches).
- **Propagate cancellation signals**: pass `AbortSignal` (request abort signals and `PlatformDeps.shutdownSignal`) into long-running I/O, SSE streams, polling loops, and background jobs. Bail out before starting irreversible side effects if `signal.aborted` is already true.
- **Release handles in `finally`**: every timer, `PubSubPort` subscription, stream reader, and abort listener must be unregistered in a `finally` block so aborted requests, timeouts, and `Container.close()` drains never leak resources.

## 3. Quota, rate-limit, and lock reservation symmetry

Every pre-allocated resource—storage upload reservations (`pending` file rows), rate-limit tokens, concurrency leases, or distributed locks—must have a symmetric release or reconciliation path on every failure mode.

- **Paired acquire and release**: whenever a workflow reserves a slot, lock, or pending record before performing I/O, release or mark it failed in `catch`/`finally` if the subsequent step throws, times out, or is aborted.
- **Atomic check-and-reserve**: never rely on non-atomic "count then insert" or "read then set" sequences under concurrency. Enforce uniqueness and caps with database constraints/transactions or atomic `Adapter` operations.
- **Crash-recovery reconciliation**: locks and pending reservations must carry bounded TTLs or expiration timestamps paired with a scheduled sweeper job (such as expired pending file cleanup) so a hard process crash (`SIGKILL` / OOM) cannot leak capacity permanently.

## 4. Optimistic run-identity predicates on async DB jobs

Background jobs, retries, and webhooks execute out of order and may overlap across workers after timeouts or transient network failures.

- **Never overwrite blindly by primary key**: after performing async I/O (storage uploads, external API calls, multi-step job work), do not run an unconditional `UPDATE ... WHERE id = $1`.
- **Guard state transitions with optimistic predicates**: include the expected state, lease/run identity, or version timestamp in the `WHERE` clause (for example, `WHERE id = $1 AND status = 'pending'` or `WHERE id = $1 AND run_id = $2`) and inspect `.returning({ id })`.
- **Treat zero updated rows as superseded**: if the conditional update affects zero rows, stop immediately and skip downstream side effects (`PubSubPort` broadcasts, follow-up jobs, external notifications) rather than clobbering newer state written by a winning run.

## 5. Domain-vs-adapter metric reconciliation

Observability is only trustworthy when `Core`/`Infra` transport telemetry and `Feature Module` domain telemetry agree on cardinality, lifecycle pairing, and outcome semantics.

- **Keep labels low-cardinality**: never place unbounded values (raw user IDs, entity UUIDs, request IDs, full URLs with query strings, or arbitrary error messages) in `MetricsPort` labels. Use normalized route templates, bounded enum statuses, and fixed operation names.
- **Pair gauges symmetrically**: every increment (`incSseConnection`, active job gauges, in-flight counters) must have an exact matching decrement in a `finally` block—including on early auth failure, write errors, and client disconnects.
- **Reconcile outcomes across layers**: adapter telemetry records transport/driver behavior (HTTP status class, cache hit/miss, queue attempt duration, rate-limit allow/deny), while domain code records business outcomes without double-counting retries or recording "success" when a downstream adapter failed or rolled back.
