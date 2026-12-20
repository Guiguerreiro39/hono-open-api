# Auth & RBAC isolation

Authentication and authorization let callers sign up or sign in with email and password, manage their own profile via `/api/v1/me`, isolate standard users from other users' resources with `404`, and grant admins cross-user `:any` access.

## Sub-features

- `auth-unauthenticated-reject` rejects unauthenticated `/api/v1/me` requests with HTTP `401` and the uniform error envelope.
- `auth-signup-signin` registers a new email/password account, rejects invalid credentials with `401`, and issues cookie sessions for seeded `user` and `admin` accounts.
- `auth-me-profile` reads `GET /api/v1/me`, rejects empty `PATCH /api/v1/me` `{}` with `422`, and persists a profile name update confirmed via read-back.
- `auth-rbac-isolation` returns `404` when a standard user fetches another user's task ID and `403` when requesting `scope=all`.
- `auth-admin-any-bypass` allows the seeded `admin` role to list `scope=all` and fetch foreign resources by ID (`200`).

## How to get to it (user POV)

- `POST /api/auth/sign-up/email` — create a new user account and session cookie.
- `POST /api/auth/sign-in/email` — sign in with email and password and receive a session cookie.
- `GET /api/v1/me` — read the authenticated user's profile.
- `PATCH /api/v1/me` — update the authenticated user's `name` or `image`.
- `GET /api/v1/tasks?scope=all` and `GET /api/v1/tasks/{id}` — exercise `:any` permission enforcement and foreign-ID `404` isolation.

## Driving it with verify.sh

Preconditions:

- Verification instance is running via `.agents/skills/verify-hono-open-api/scripts/verify.sh launch` with seeded `admin@example.com` and `user@example.com` accounts.
- `.agents/skills/verify-hono-open-api/scripts/verify.sh doctor` exits `0`.

- **Run full auth drive.** Execute `.agents/skills/verify-hono-open-api/scripts/verify.sh drive auth`. Exit code `0` and a `PASS` row appear in `${EVIDENCE_DIR}/summary.tsv`.
- **Verify auth gates and sign-up/sign-in.** The drive checks `GET /api/v1/me` unauthenticated (`401`), signs up a disposable email account (`200`), checks wrong password sign-in (`401`), and signs in as `user@example.com` and `admin@example.com` (`200`) into private cookie jars under `${VERIFY_STATE_DIR}/cookies/`.
- **Verify profile persistence.** The drive sends `PATCH /api/v1/me` with `{}` (`422`), updates `name` (`200`), reads back `GET /api/v1/me` confirming the persisted name, and restores `"Seed User"`.
- **Verify RBAC isolation and `:any` bypass.** The newly signed-up user creates a task (`201`). Standard `user@example.com` receives `404` on `GET /api/v1/tasks/{id}` and `403` on `GET /api/v1/tasks?scope=all`. Admin `admin@example.com` receives `200` on both `GET /api/v1/tasks?scope=all` (containing the foreign task ID) and `GET /api/v1/tasks/{id}`. The drive deletes the temporary task (`204`).
- **Proof.** Inspect `${EVIDENCE_DIR}/auth-<timestamp>/` for redacted JSON responses (`unauthenticated-me.json`, `signup-redacted.json`, `invalid-signin.json`, `me-user.json`, `me-patch-empty.json`, `me-patch-readback.json`, `rbac-foreign-404.json`, `rbac-user-scope-all-403.json`, `rbac-admin-scope-all-200.json`, `rbac-admin-foreign-200.json`, `result.json`).

## Gotchas

- Auth mutations (`/api/auth/sign-in/*`, `/api/auth/sign-up/*`) are rate-limited to `10` requests per minute per IP when `RATE_LIMIT_ENABLED=true`. Running `drive auth` more than twice within 60 seconds can trigger `429` unless `VERIFY_RATE_LIMIT_ENABLED=false` is set before `launch`.
- Cookie jars are stored strictly in `${VERIFY_STATE_DIR}/cookies/` (`0700`) and destroyed on `cleanup`. Evidence files redact Better Auth `token` fields and never store `Set-Cookie` headers.
- Non-privileged users intentionally receive `404` (not `403`) on foreign resource IDs to prevent resource ID enumeration.
