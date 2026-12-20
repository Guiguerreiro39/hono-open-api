# Presigned file upload, download & deletion

The files API lets authenticated users initialize a presigned upload, upload bytes directly to a signed storage URL, finalize and validate magic bytes, download via both a signed URL and the authenticated proxy endpoint, and delete both database metadata and the underlying stored object.

## Sub-features

- `files-presign` initializes a `pending` file record and signed `PUT` URL via `POST /api/v1/files/presign` (`201`).
- `files-upload-complete` uploads raw bytes to the signed URL (`200`) and promotes the record to `ready` via `POST /api/v1/files/{id}/complete` (`200`).
- `files-list` returns the completed `ready` file in `GET /api/v1/files` (`200`).
- `files-download` retrieves identical bytes from both `GET /api/v1/files/{id}/url` (signed GET) and `GET /api/v1/files/{id}/download` (authenticated stream).
- `files-delete` removes the database record and underlying storage object (`204`), causing both proxy and signed downloads to return `404`.

## How to get to it (user POV)

- `POST /api/v1/files/presign` — request a presigned `uploadUrl` and `pending` file metadata.
- `PUT <uploadUrl>` — upload exact payload bytes directly to the signed `/_storage/object` URL.
- `POST /api/v1/files/{id}/complete` — validate uploaded bytes and mark the file `ready`.
- `GET /api/v1/files` — list `ready` files owned by the caller.
- `GET /api/v1/files/{id}/url` — obtain a time-limited signed download URL.
- `GET /api/v1/files/{id}/download` — stream the file directly through the authenticated API.
- `DELETE /api/v1/files/{id}` — delete the file metadata and storage object (`204`).

## Driving it with verify.sh

Preconditions:

- Verification instance is running via `.agents/skills/verify-hono-open-api/scripts/verify.sh launch` with `STORAGE_DRIVER=local` pointing to an isolated directory inside `VERIFY_STATE_DIR`.
- `.agents/skills/verify-hono-open-api/scripts/verify.sh doctor` exits `0`.

- **Run full files drive.** Execute `.agents/skills/verify-hono-open-api/scripts/verify.sh drive files`. Exit code `0` and a `PASS` row appear in `${EVIDENCE_DIR}/summary.tsv`.
- **Presign, upload & complete.** The drive posts `{ originalName, mimeType: "text/plain", sizeBytes }` to `POST /api/v1/files/presign` (`201`), sends `PUT` with exact payload bytes to `uploadUrl` (`200`), and calls `POST /api/v1/files/{id}/complete` (`200`, `status: "ready"`).
- **Verify list & dual downloads.** The drive lists `GET /api/v1/files` confirming the `ready` file appears, fetches a signed download URL via `GET /api/v1/files/{id}/url`, downloads from both the signed URL and `GET /api/v1/files/{id}/download`, and asserts both downloaded files match the uploaded bytes exactly.
- **Verify deletion & object cleanup.** The drive calls `DELETE /api/v1/files/{id}` (`204`), then confirms both `GET /api/v1/files/{id}/download` and the previously issued signed download URL return `404`.
- **Proof.** Inspect `${EVIDENCE_DIR}/files-<timestamp>/` for `presign.json`, `complete.json`, `list.json`, `signed-url-download.txt`, `proxy-download.txt`, `delete-verify-404.json`, and `result.json`.

## Gotchas

- `LocalStorageAdapter` validates the exact `Content-Length` and body byte length against the `sizeBytes` signed in `POST /api/v1/files/presign`. Always upload with `curl --data-binary @<file>` (never `-d`, which strips newlines).
- `POST /api/v1/files/{id}/complete` verifies magic bytes / valid UTF-8 for the declared MIME type; an empty or binary payload declared as `text/plain` is rejected with `422`.
- Signed URLs are built from `BETTER_AUTH_URL`; `verify.sh launch` sets `BETTER_AUTH_URL` to `http://${VERIFY_HOST}:${VERIFY_PORT}` so signed `/_storage/object` URLs target the active verification server.
- Files uploaded during verification are stored inside `${VERIFY_STATE_DIR}/storage` and removed on `cleanup`, leaving the repository's `./.storage/` untouched.
