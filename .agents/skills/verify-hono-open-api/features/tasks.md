# Tasks CRUD, keyset pagination & live SSE

The tasks API lets authenticated users create, read, update, paginate, delete, and stream live realtime updates for their tasks over Server-Sent Events (SSE).

## Sub-features

- `tasks-crud` creates tasks (`201`), reads by ID (`200`), rejects empty `PATCH {}` (`422`), updates fields (`200`) with read-back verification, and deletes tasks (`204` followed by `404`).
- `tasks-pagination` pages results with `limit` and `base64url` `{ v, id }` `cursor` tokens without overlapping items.
- `tasks-live-sse` streams an initial `event: init` snapshot on `GET /api/v1/tasks/live` and pushes a fresh `event: update` payload when a task is mutated.

## How to get to it (user POV)

- `POST /api/v1/tasks` — create a task (`201`).
- `GET /api/v1/tasks?limit=<n>&cursor=<token>` — list tasks with keyset cursor pagination.
- `GET /api/v1/tasks/{id}` — fetch a single task by UUID.
- `PATCH /api/v1/tasks/{id}` — update task `name` and/or `done`.
- `DELETE /api/v1/tasks/{id}` — delete a task (`204`).
- `GET /api/v1/tasks/live` — open an authenticated `text/event-stream` SSE subscription.

## Driving it with verify.sh

Preconditions:

- Verification instance is running via `.agents/skills/verify-hono-open-api/scripts/verify.sh launch` with seeded `user@example.com`.
- `.agents/skills/verify-hono-open-api/scripts/verify.sh doctor` exits `0`.

- **Run full tasks drive.** Execute `.agents/skills/verify-hono-open-api/scripts/verify.sh drive tasks`. Exit code `0` and a `PASS` row appear in `${EVIDENCE_DIR}/summary.tsv`.
- **Verify CRUD and validation.** The drive creates three tasks (`201`), reads back the first (`200`), verifies empty `PATCH {}` returns `422`, patches `name` and `done: true` (`200`), and reads back `GET /api/v1/tasks/{id}` confirming persistence.
- **Verify keyset pagination.** The drive requests `GET /api/v1/tasks?limit=2` (`hasMore: true`, non-empty `nextCursor`), then requests `GET /api/v1/tasks?limit=2&cursor=<nextCursor>` and confirms disjoint task IDs across both pages.
- **Verify live SSE stream.** The drive opens `GET /api/v1/tasks/live` with `curl -N`, waits for `event: init`, creates a fourth task (`POST /api/v1/tasks`), and verifies an `event: update` frame arrives containing the newly created task ID and name before closing the stream cleanly.
- **Verify deletion.** The drive deletes all created tasks (`204`) and confirms `GET /api/v1/tasks/{id}` returns `404`.
- **Proof.** Inspect `${EVIDENCE_DIR}/tasks-<timestamp>/` for `create-1.json`, `patch-empty-422.json`, `patch-1.json`, `get-1-after-patch.json`, `list-page-1.json`, `list-page-2.json`, `sse-stream.txt`, `delete-verify-404.json`, and `result.json`.

## Gotchas

- `GET /api/v1/tasks/live` keeps the HTTP connection open indefinitely; always use a bounded `--max-time` and kill the background `curl` reader after observing the `event: update` frame.
- Keyset pagination orders by `(createdAt DESC, id DESC)` with millisecond `timestamptz(3)` precision; the harness checks disjoint ID sets across pages rather than assuming an empty pre-existing task list.
- Always use `curl -N` (`--no-buffer`) when reading SSE streams so frames flush to disk immediately.
