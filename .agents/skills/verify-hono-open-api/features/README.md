# `hono-open-api` verification map

This directory is the maintained source for verifying the user-facing HTTP and SSE behavior of `hono-open-api`. Read this index before driving the API, then follow the matching feature file as the recipe.

## Baseline preconditions

- Launch an isolated API instance with `.agents/skills/verify-hono-open-api/scripts/verify.sh launch` (default `http://127.0.0.1:9999`, override with `VERIFY_PORT`).
- Allow `launch` to boot an ephemeral `postgres:17-alpine` container (or supply an empty disposable PostgreSQL 17 instance via `VERIFY_DATABASE_URL`), run committed migrations (`pnpm db:migrate`), and seed the default accounts (`admin@example.com` and `user@example.com`) via `pnpm db:seed`.
- Confirm `launch` uses an isolated temporary storage directory inside `VERIFY_STATE_DIR` so `./.storage/` is untouched.
- Run `.agents/skills/verify-hono-open-api/scripts/verify.sh doctor` and require `SERVER_PID` alive, ephemeral PostgreSQL healthy, `/health` HTTP `200`, and `/ready` HTTP `200`.
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Start every recipe from the baseline launched state unless its preconditions state otherwise.
- Run every feature through `.agents/skills/verify-hono-open-api/scripts/verify.sh drive <feature>` (or `drive all`).
- Treat every command and route path as literal.
- Keep session cookie jars exclusively in `${VERIFY_STATE_DIR}/cookies/` (`chmod 700`) and redact session tokens before saving JSON evidence.
- Clean up test-created tasks and files within each feature drive, and run `verify.sh cleanup` after verification completes without deleting the evidence directory.

## Proof and skip reporting

- Capture both the action response and a read-back verification (for mutations, read back via `GET`; for deletions, verify `404` on follow-up read).
- Record a summary row in `${EVIDENCE_DIR}/summary.tsv` and per-feature `result.json` with every run.
- Verify side effects alongside status codes: database persistence on read-back, SSE `update` frame delivery on mutation, and signed storage object deletion (`404` on signed GET after `DELETE`).
- Report any unreachable path with the attempted command and unmet precondition. Never report a skipped feature as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user-facing HTTP/SSE entry point.
3. `Driving it with verify.sh` starts with `Preconditions:` and pairs each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep internal implementation details out of the map. Name only user routes, stable payloads/status codes, required state, commands, and observable proof.

## Features

- [System probes, metrics & OpenAPI](./system.md) covers `/`, `/health`, `/ready`, `/metrics`, `/doc` (OpenAPI `3.1.0`), and `/reference`.
- [Auth & RBAC isolation](./auth.md) covers sign-up, sign-in, `/api/v1/me` profile updates, non-privileged foreign-ID `404` isolation, and admin `:any` bypass.
- [Tasks CRUD, keyset pagination & live SSE](./tasks.md) covers task creation, updates, keyset pagination cursors, live SSE `init`/`update` streaming, and deletion.
- [Presigned file upload, download & deletion](./files.md) covers presigned upload initialization, signed PUT, upload completion, signed & proxy downloads, and storage deletion.
