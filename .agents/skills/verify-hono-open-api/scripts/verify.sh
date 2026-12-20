#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"

VERIFY_HOST="${VERIFY_HOST:-127.0.0.1}"
VERIFY_PORT="${VERIFY_PORT:-9999}"
VERIFY_BASE_URL="${VERIFY_BASE_URL:-http://${VERIFY_HOST}:${VERIFY_PORT}}"
VERIFY_STATE_DIR="${VERIFY_STATE_DIR:-${TMPDIR:-/tmp}/verify-hono-open-api-state-${VERIFY_PORT}}"
VERIFY_EVIDENCE_ROOT="${VERIFY_EVIDENCE_ROOT:-${TMPDIR:-/tmp}/verify-hono-open-api-evidence}"
VERIFY_DATABASE_URL="${VERIFY_DATABASE_URL:-}"
VERIFY_PG_IMAGE="${VERIFY_PG_IMAGE:-postgres:17-alpine}"
VERIFY_PG_PORT="${VERIFY_PG_PORT:-}"
VERIFY_READY_TIMEOUT_SEC="${VERIFY_READY_TIMEOUT_SEC:-45}"
VERIFY_RATE_LIMIT_ENABLED="${VERIFY_RATE_LIMIT_ENABLED:-true}"
VERIFY_NODE_BIN="${VERIFY_NODE_BIN:-node}"

STATE_FILE="${VERIFY_STATE_DIR}/state.env"
TSX_BIN="${REPO_ROOT}/node_modules/.bin/tsx"

SEED_USER_EMAIL="user@example.com"
SEED_USER_PASSWORD="UserPassword123!"
SEED_ADMIN_EMAIL="admin@example.com"
SEED_ADMIN_PASSWORD="AdminPassword123!"

LAUNCH_IN_PROGRESS=0
LAUNCHED_PID=""
LAUNCHED_PGID=""
LAUNCHED_PG_CONTAINER=""
LAUNCHED_SERVER_LOG=""

log_info() {
  printf '[verify] %s\n' "$*"
}

log_err() {
  printf '[verify][error] %s\n' "$*" >&2
}

utc_timestamp() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

utc_compact() {
  date -u +%Y%m%dT%H%M%SZ
}

shell_quote() {
  local val="$1"
  printf "'%s'" "$(printf '%s' "$val" | sed "s/'/'\\\\''/g")"
}

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log_err "Required command not found: ${cmd}"
    exit 1
  fi
}

is_pid_alive() {
  local pid="$1"
  if [ -z "$pid" ]; then
    return 1
  fi
  kill -0 "$pid" 2>/dev/null
}

is_pgid_alive() {
  local pgid="$1"
  if [ -z "$pgid" ]; then
    return 1
  fi
  kill -0 -- "-${pgid}" 2>/dev/null
}

terminate_pgid() {
  local pgid="$1"
  local pid="$2"

  if [ -z "$pgid" ] && [ -z "$pid" ]; then
    return 0
  fi

  if [ -n "$pgid" ] && is_pgid_alive "$pgid"; then
    kill -TERM -- "-${pgid}" 2>/dev/null || true
  elif [ -n "$pid" ] && is_pid_alive "$pid"; then
    kill -TERM "$pid" 2>/dev/null || true
  else
    return 0
  fi

  local attempts=0
  while [ "$attempts" -lt 25 ]; do
    if ! is_pgid_alive "$pgid" && ! is_pid_alive "$pid"; then
      return 0
    fi
    sleep 0.2
    attempts=$((attempts + 1))
  done

  log_info "Process group ${pgid} did not exit after SIGTERM; escalating to SIGKILL"
  if [ -n "$pgid" ] && is_pgid_alive "$pgid"; then
    kill -KILL -- "-${pgid}" 2>/dev/null || true
  fi
  if [ -n "$pid" ] && is_pid_alive "$pid"; then
    kill -KILL "$pid" 2>/dev/null || true
  fi

  attempts=0
  while [ "$attempts" -lt 10 ]; do
    if ! is_pgid_alive "$pgid" && ! is_pid_alive "$pid"; then
      return 0
    fi
    sleep 0.2
    attempts=$((attempts + 1))
  done
}

is_port_listening() {
  local host="$1"
  local port="$2"
  "${VERIFY_NODE_BIN}" -e '
const net = require("node:net");
const host = process.argv[1];
const port = Number(process.argv[2]);
const socket = net.createConnection({ host, port });
const timer = setTimeout(() => {
  socket.destroy();
  process.exit(1);
}, 500);
socket.once("connect", () => {
  clearTimeout(timer);
  socket.destroy();
  process.exit(0);
});
socket.once("error", (err) => {
  clearTimeout(timer);
  if (err && err.code === "EPERM") {
    const probe = net.createServer();
    probe.once("error", (bindErr) => {
      process.exit(bindErr && bindErr.code === "EADDRINUSE" ? 0 : 1);
    });
    probe.listen({ host, port, exclusive: true }, () => {
      probe.close(() => process.exit(1));
    });
    return;
  }
  process.exit(1);
});
' "$host" "$port"
}

append_summary() {
  local evidence_dir="$1"
  local feature="$2"
  local status="$3"
  local checks="$4"
  local artifact_path="$5"
  local summary_file="${evidence_dir}/summary.tsv"

  if [ ! -f "$summary_file" ]; then
    printf 'timestamp\tfeature\tstatus\tchecks\tevidence_path\n' > "$summary_file"
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$(utc_timestamp)" "$feature" "$status" "$checks" "$artifact_path" >> "$summary_file"
}

load_state() {
  if [ ! -f "$STATE_FILE" ]; then
    log_err "No active verification state found at ${STATE_FILE}. Run 'verify.sh launch' first."
    return 1
  fi
  # shellcheck disable=SC1090
  . "$STATE_FILE"
}

on_launch_exit() {
  local exit_code="$?"
  if [ "$LAUNCH_IN_PROGRESS" -eq 1 ]; then
    log_err "Launch failed (exit ${exit_code}); cleaning up verification resources"
    if [ -n "$LAUNCHED_SERVER_LOG" ] && [ -f "$LAUNCHED_SERVER_LOG" ]; then
      log_err "--- Last 60 lines of ${LAUNCHED_SERVER_LOG} ---"
      tail -n 60 "$LAUNCHED_SERVER_LOG" >&2 || true
      log_err "--- End of server log ---"
    fi
    if [ -n "$LAUNCHED_PGID" ] || [ -n "$LAUNCHED_PID" ]; then
      terminate_pgid "$LAUNCHED_PGID" "$LAUNCHED_PID"
    fi
    if [ -n "$LAUNCHED_PG_CONTAINER" ]; then
      docker rm -f -v "$LAUNCHED_PG_CONTAINER" >/dev/null 2>&1 || true
    fi
    rm -rf "$VERIFY_STATE_DIR"
  fi
}

wait_for_postgres() {
  local db_url="$1"
  local pg_container="$2"
  local deadline=30
  local elapsed=0

  while [ "$elapsed" -lt "$deadline" ]; do
    if [ -n "$pg_container" ]; then
      local running
      running="$(docker inspect -f '{{.State.Running}}' "$pg_container" 2>/dev/null || echo "false")"
      if [ "$running" != "true" ]; then
        log_err "PostgreSQL container ${pg_container} stopped unexpectedly"
        docker logs --tail 40 "$pg_container" >&2 || true
        return 1
      fi
    fi

    if (
      cd "$REPO_ROOT"
      "${VERIFY_NODE_BIN}" -e '
const { Client } = require("pg");
const client = new Client({ connectionString: process.argv[1], connectionTimeoutMillis: 1500 });
client.connect()
  .then(() => client.query("SELECT 1"))
  .then(() => client.end())
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
' "$db_url"
    ) >/dev/null 2>&1; then
      return 0
    fi

    sleep 1
    elapsed=$((elapsed + 1))
  done

  log_err "Timed out waiting for PostgreSQL to accept TCP connections after ${deadline}s"
  if [ -n "$pg_container" ]; then
    docker logs --tail 40 "$pg_container" >&2 || true
  fi
  return 1
}

cmd_launch() {
  require_cmd "$VERIFY_NODE_BIN"
  require_cmd curl

  if [ ! -x "$TSX_BIN" ]; then
    log_err "tsx binary not found at ${TSX_BIN}. Run 'pnpm install' first."
    exit 1
  fi

  if [ -f "$STATE_FILE" ]; then
    local existing_pid=""
    existing_pid="$(grep '^SERVER_PID=' "$STATE_FILE" | head -n 1 | sed "s/^SERVER_PID=//; s/'//g" || true)"
    if [ -n "$existing_pid" ] && is_pid_alive "$existing_pid"; then
      log_err "Refusing to launch: an active verification server (PID ${existing_pid}) is already recorded in ${STATE_FILE}. Run 'verify.sh cleanup' first."
      exit 1
    fi
  fi

  if is_port_listening "$VERIFY_HOST" "$VERIFY_PORT"; then
    log_err "Refusing to launch: ${VERIFY_HOST}:${VERIFY_PORT} is already in use. Stop the existing server or set VERIFY_PORT."
    exit 1
  fi

  if curl -fsS --max-time 2 "${VERIFY_BASE_URL}/health" >/dev/null 2>&1; then
    log_err "Refusing to launch: ${VERIFY_BASE_URL}/health is already answering."
    exit 1
  fi

  LAUNCH_IN_PROGRESS=1
  trap on_launch_exit EXIT

  umask 077
  mkdir -p "${VERIFY_STATE_DIR}/cookies" "${VERIFY_STATE_DIR}/storage"
  chmod 700 "${VERIFY_STATE_DIR}" "${VERIFY_STATE_DIR}/cookies" "${VERIFY_STATE_DIR}/storage"

  local run_id
  run_id="$(utc_compact)-$$"
  local evidence_dir="${VERIFY_EVIDENCE_ROOT}/${run_id}"
  mkdir -p "${evidence_dir}"
  chmod 755 "${evidence_dir}"

  local storage_dir="${VERIFY_STATE_DIR}/storage"
  local server_log="${VERIFY_STATE_DIR}/server.log"
  LAUNCHED_SERVER_LOG="$server_log"

  local db_url=""
  local pg_container_id=""
  local pg_container_name=""
  local db_mode="external"

  if [ -n "$VERIFY_DATABASE_URL" ]; then
    db_url="$VERIFY_DATABASE_URL"
    log_info "Using provided VERIFY_DATABASE_URL"
  else
    require_cmd docker
    if ! docker info >/dev/null 2>&1; then
      log_err "Docker daemon is not reachable. Start Docker or provide VERIFY_DATABASE_URL."
      exit 1
    fi

    db_mode="ephemeral-docker"
    local run_id_lower
    run_id_lower="$(printf '%s' "$run_id" | tr '[:upper:]' '[:lower:]')"
    pg_container_name="verify-hono-open-api-pg-${VERIFY_PORT}-${run_id_lower}"

    local port_binding="127.0.0.1::5432"
    if [ -n "$VERIFY_PG_PORT" ]; then
      port_binding="127.0.0.1:${VERIFY_PG_PORT}:5432"
    fi

    log_info "Starting ephemeral PostgreSQL container (${VERIFY_PG_IMAGE})..."
    pg_container_id="$(docker run -d \
      --name "${pg_container_name}" \
      --label verify.harness=verify-hono-open-api \
      --label "verify.run_id=${run_id}" \
      -e POSTGRES_USER=verify \
      -e POSTGRES_PASSWORD=verify \
      -e POSTGRES_DB=verify_app \
      -p "${port_binding}" \
      "${VERIFY_PG_IMAGE}")"
    LAUNCHED_PG_CONTAINER="$pg_container_id"

    local mapped_port_line
    mapped_port_line="$(docker port "${pg_container_id}" 5432/tcp | head -n 1)"
    local mapped_pg_port="${mapped_port_line##*:}"
    if [ -z "$mapped_pg_port" ]; then
      log_err "Failed to resolve mapped PostgreSQL host port for container ${pg_container_id}"
      exit 1
    fi

    db_url="postgresql://verify:verify@127.0.0.1:${mapped_pg_port}/verify_app"
    log_info "Waiting for ephemeral PostgreSQL on 127.0.0.1:${mapped_pg_port}..."
  fi

  wait_for_postgres "$db_url" "$pg_container_id"

  local auth_secret="verify-harness-ephemeral-secret-do-not-use-in-prod-0123456789"

  log_info "Running database migrations..."
  (
    cd "$REPO_ROOT"
    NODE_ENV=development \
    PORT="${VERIFY_PORT}" \
    DATABASE_URL="${db_url}" \
    BETTER_AUTH_URL="${VERIFY_BASE_URL}" \
    BETTER_AUTH_SECRET="${auth_secret}" \
    STORAGE_DRIVER=local \
    STORAGE_LOCAL_DIR="${storage_dir}" \
    REDIS_URL="" \
    S3_BUCKET="" \
    METRICS_TOKEN="" \
    LOG_LEVEL=info \
    "$TSX_BIN" src/infra/db/migrate.ts >"${VERIFY_STATE_DIR}/migrate.log" 2>&1
  )

  log_info "Seeding verification database..."
  (
    cd "$REPO_ROOT"
    NODE_ENV=development \
    PORT="${VERIFY_PORT}" \
    DATABASE_URL="${db_url}" \
    BETTER_AUTH_URL="${VERIFY_BASE_URL}" \
    BETTER_AUTH_SECRET="${auth_secret}" \
    STORAGE_DRIVER=local \
    STORAGE_LOCAL_DIR="${storage_dir}" \
    REDIS_URL="" \
    S3_BUCKET="" \
    METRICS_TOKEN="" \
    LOG_LEVEL=info \
    "$TSX_BIN" src/infra/db/seed.ts >"${VERIFY_STATE_DIR}/seed.log" 2>&1
  )

  log_info "Spawning API server on ${VERIFY_BASE_URL} in detached process group..."
  local server_pid
  server_pid="$(
    cd "$REPO_ROOT"
    NODE_ENV=development \
    PORT="${VERIFY_PORT}" \
    DATABASE_URL="${db_url}" \
    BETTER_AUTH_URL="${VERIFY_BASE_URL}" \
    BETTER_AUTH_SECRET="${auth_secret}" \
    STORAGE_DRIVER=local \
    STORAGE_LOCAL_DIR="${storage_dir}" \
    REDIS_URL="" \
    S3_BUCKET="" \
    METRICS_ENABLED=true \
    METRICS_TOKEN="" \
    RATE_LIMIT_ENABLED="${VERIFY_RATE_LIMIT_ENABLED}" \
    SHUTDOWN_DRAIN_DELAY_MS=0 \
    LOG_LEVEL=info \
    "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const tsxBin = process.argv[1];
const logPath = process.argv[2];
const outFd = fs.openSync(logPath, "a", 0o600);
const child = spawn(tsxBin, ["src/index.ts"], {
  cwd: process.cwd(),
  env: process.env,
  detached: true,
  stdio: ["ignore", outFd, outFd],
});
fs.closeSync(outFd);
child.unref();
process.stdout.write(String(child.pid));
' "$TSX_BIN" "$server_log"
  )"

  if [ -z "$server_pid" ]; then
    log_err "Failed to spawn API server process"
    exit 1
  fi

  LAUNCHED_PID="$server_pid"
  LAUNCHED_PGID="$server_pid"

  cat > "$STATE_FILE" <<EOF
VERIFY_RUN_ID=$(shell_quote "$run_id")
VERIFY_BASE_URL=$(shell_quote "$VERIFY_BASE_URL")
VERIFY_HOST=$(shell_quote "$VERIFY_HOST")
VERIFY_PORT=$(shell_quote "$VERIFY_PORT")
SERVER_PID=$(shell_quote "$server_pid")
SERVER_PGID=$(shell_quote "$server_pid")
PG_CONTAINER_ID=$(shell_quote "$pg_container_id")
PG_CONTAINER_NAME=$(shell_quote "$pg_container_name")
STORAGE_DIR=$(shell_quote "$storage_dir")
SERVER_LOG=$(shell_quote "$server_log")
EVIDENCE_DIR=$(shell_quote "$evidence_dir")
DB_MODE=$(shell_quote "$db_mode")
EOF
  chmod 600 "$STATE_FILE"

  log_info "Polling ${VERIFY_BASE_URL}/ready (timeout ${VERIFY_READY_TIMEOUT_SEC}s)..."
  local waited=0
  local ready_body=""
  local ready_ok=0

  while [ "$waited" -lt "$VERIFY_READY_TIMEOUT_SEC" ]; do
    if ! is_pid_alive "$server_pid"; then
      log_err "API server (PID ${server_pid}) exited prematurely during startup"
      exit 1
    fi

    ready_body="$(curl -sS --max-time 2 -w '\n%{http_code}' "${VERIFY_BASE_URL}/ready" 2>/dev/null || true)"
    if [ -n "$ready_body" ]; then
      local ready_code
      ready_code="$(printf '%s\n' "$ready_body" | tail -n 1)"
      local ready_json
      ready_json="$(printf '%s\n' "$ready_body" | sed '$d')"

      if [ "$ready_code" = "200" ] && "${VERIFY_NODE_BIN}" -e '
const data = JSON.parse(process.argv[1]);
if (data.status === "ok" && data.checks && data.checks.db && data.checks.db.status === "ok") {
  process.exit(0);
}
process.exit(1);
' "$ready_json" >/dev/null 2>&1; then
        ready_ok=1
        break
      fi
    fi

    sleep 1
    waited=$((waited + 1))
  done

  if [ "$ready_ok" -ne 1 ]; then
    log_err "Timed out waiting for ${VERIFY_BASE_URL}/ready after ${VERIFY_READY_TIMEOUT_SEC}s"
    exit 1
  fi

  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const payload = {
  runId: process.argv[1],
  timestamp: process.argv[2],
  baseUrl: process.argv[3],
  port: Number(process.argv[4]),
  dbMode: process.argv[5],
  storageDriver: "local",
  rateLimitEnabled: process.argv[6] === "true",
};
fs.writeFileSync(process.argv[7], JSON.stringify(payload, null, 2) + "\n", "utf8");
' "$run_id" "$(utc_timestamp)" "$VERIFY_BASE_URL" "$VERIFY_PORT" "$db_mode" "$VERIFY_RATE_LIMIT_ENABLED" "${evidence_dir}/launch.json"

  append_summary "$evidence_dir" "launch" "PASS" "ready" "${evidence_dir}/launch.json"

  LAUNCH_IN_PROGRESS=0
  trap - EXIT

  log_info "Ready: ${VERIFY_BASE_URL} (PID=${server_pid}, PGID=${server_pid}, db=${db_mode})"
  log_info "Evidence dir: ${evidence_dir}"
}

cmd_doctor() {
  require_cmd "$VERIFY_NODE_BIN"
  require_cmd curl

  if ! load_state; then
    exit 1
  fi

  local failed=0

  if is_pid_alive "${SERVER_PID:-}"; then
    log_info "PID check: OK (PID=${SERVER_PID}, PGID=${SERVER_PGID})"
  else
    log_err "PID check: FAIL (PID=${SERVER_PID:-unset} is not running)"
    failed=1
  fi

  if [ -n "${PG_CONTAINER_ID:-}" ]; then
    local pg_running
    pg_running="$(docker inspect -f '{{.State.Running}}' "${PG_CONTAINER_ID}" 2>/dev/null || echo "false")"
    if [ "$pg_running" = "true" ]; then
      log_info "PostgreSQL container: OK (${PG_CONTAINER_NAME})"
    else
      log_err "PostgreSQL container: FAIL (${PG_CONTAINER_ID} not running)"
      failed=1
    fi
  else
    log_info "PostgreSQL container: external (VERIFY_DATABASE_URL)"
  fi

  local health_raw
  health_raw="$(curl -sS --max-time 3 -w '\n%{http_code}' "${VERIFY_BASE_URL}/health" 2>/dev/null || true)"
  local health_code
  health_code="$(printf '%s\n' "$health_raw" | tail -n 1)"
  local health_json
  health_json="$(printf '%s\n' "$health_raw" | sed '$d')"

  if [ "$health_code" = "200" ] && "${VERIFY_NODE_BIN}" -e '
const d = JSON.parse(process.argv[1]);
process.exit(d.status === "ok" ? 0 : 1);
' "$health_json" >/dev/null 2>&1; then
    log_info "GET /health: OK (HTTP 200)"
  else
    log_err "GET /health: FAIL (HTTP ${health_code:-none})"
    failed=1
  fi

  local ready_raw
  ready_raw="$(curl -sS --max-time 3 -w '\n%{http_code}' "${VERIFY_BASE_URL}/ready" 2>/dev/null || true)"
  local ready_code
  ready_code="$(printf '%s\n' "$ready_raw" | tail -n 1)"
  local ready_json
  ready_json="$(printf '%s\n' "$ready_raw" | sed '$d')"

  if [ "$ready_code" = "200" ] && "${VERIFY_NODE_BIN}" -e '
const d = JSON.parse(process.argv[1]);
process.exit(d.status === "ok" && d.checks && d.checks.db && d.checks.db.status === "ok" ? 0 : 1);
' "$ready_json" >/dev/null 2>&1; then
    log_info "GET /ready: OK (HTTP 200, db=ok)"
  else
    log_err "GET /ready: FAIL (HTTP ${ready_code:-none})"
    failed=1
  fi

  log_info "Base URL: ${VERIFY_BASE_URL}"
  log_info "Evidence dir: ${EVIDENCE_DIR}"

  if [ "$failed" -ne 0 ]; then
    exit 1
  fi
}

http_request() {
  local method="$1"
  local url="$2"
  local out_body="$3"
  shift 3
  curl -sS --max-time 15 -X "$method" -o "$out_body" -w '%{http_code}' "$@" "$url"
}

assert_status() {
  local label="$1"
  local actual="$2"
  local expected="$3"
  local body_file="${4:-}"
  if [ "$actual" != "$expected" ]; then
    log_err "${label}: expected HTTP ${expected}, got HTTP ${actual}"
    if [ -n "$body_file" ] && [ -f "$body_file" ]; then
      log_err "Response body: $(head -c 500 "$body_file")"
    fi
    return 1
  fi
}

redact_json_file() {
  local input_file="$1"
  local output_file="$2"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const parsed = JSON.parse(raw);
function redact(node) {
  if (Array.isArray(node)) {
    return node.map(redact);
  }
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "token" || k === "sessionToken" || k === "accessToken" || k === "refreshToken") {
        out[k] = "[REDACTED]";
      }
      else if ((k === "uploadUrl" || k === "url") && typeof v === "string") {
        out[k] = v.replace(/([?&]sig=)[^&]+/g, "$1[REDACTED]");
      }
      else {
        out[k] = redact(v);
      }
    }
    return out;
  }
  return node;
}
fs.writeFileSync(process.argv[2], JSON.stringify(redact(parsed), null, 2) + "\n", "utf8");
' "$input_file" "$output_file"
}

ensure_session_cookie() {
  local email="$1"
  local password="$2"
  local cookie_file="$3"

  if [ -f "$cookie_file" ]; then
    local probe_body="${VERIFY_STATE_DIR}/probe-me.json"
    local probe_code
    probe_code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/me" "$probe_body" -b "$cookie_file")"
    rm -f "$probe_body"
    if [ "$probe_code" = "200" ]; then
      return 0
    fi
  fi

  local signin_body="${VERIFY_STATE_DIR}/signin-tmp.json"
  local payload
  payload="$("${VERIFY_NODE_BIN}" -e 'process.stdout.write(JSON.stringify({ email: process.argv[1], password: process.argv[2] }));' "$email" "$password")"
  local code
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/auth/sign-in/email" "$signin_body" \
    -H "Content-Type: application/json" \
    -c "$cookie_file" \
    --data "$payload")"
  chmod 600 "$cookie_file" 2>/dev/null || true

  if [ "$code" != "200" ]; then
    log_err "Sign-in failed for ${email} (HTTP ${code})"
    rm -f "$signin_body"
    return 1
  fi
  rm -f "$signin_body"
}

drive_system() {
  local fdir="${EVIDENCE_DIR}/system-$(utc_compact)"
  mkdir -p "$fdir"
  local checks=0

  local code
  code="$(http_request "GET" "${VERIFY_BASE_URL}/" "${fdir}/root.json")"
  assert_status "GET /" "$code" "200" "${fdir}/root.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!d.name || d.status !== "ok") process.exit(1);
' "${fdir}/root.json"
  checks=$((checks + 1))

  code="$(http_request "GET" "${VERIFY_BASE_URL}/health" "${fdir}/health.json")"
  assert_status "GET /health" "$code" "200" "${fdir}/health.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.status !== "ok" || !d.timestamp) process.exit(1);
' "${fdir}/health.json"
  checks=$((checks + 1))

  code="$(http_request "GET" "${VERIFY_BASE_URL}/ready" "${fdir}/ready.json")"
  assert_status "GET /ready" "$code" "200" "${fdir}/ready.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.status !== "ok" || !d.checks || d.checks.db.status !== "ok") process.exit(1);
' "${fdir}/ready.json"
  checks=$((checks + 1))

  code="$(http_request "GET" "${VERIFY_BASE_URL}/metrics" "${fdir}/metrics.txt")"
  assert_status "GET /metrics" "$code" "200" "${fdir}/metrics.txt"
  if ! grep -q "http_requests_total" "${fdir}/metrics.txt"; then
    log_err "GET /metrics missing http_requests_total"
    return 1
  fi
  checks=$((checks + 1))

  code="$(http_request "GET" "${VERIFY_BASE_URL}/doc" "${fdir}/openapi.json")"
  assert_status "GET /doc" "$code" "200" "${fdir}/openapi.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (doc.openapi !== "3.1.0") throw new Error("Expected OpenAPI 3.1.0, got " + doc.openapi);
const schemes = doc.components && doc.components.securitySchemes ? doc.components.securitySchemes : {};
if (!schemes.bearerAuth || !schemes.cookieAuth) throw new Error("Missing securitySchemes");
const requiredPaths = ["/health", "/ready", "/api/v1/me", "/api/v1/tasks", "/api/v1/tasks/live", "/api/v1/files", "/api/v1/files/presign"];
for (const p of requiredPaths) {
  if (!doc.paths || !doc.paths[p]) throw new Error("Missing OpenAPI path: " + p);
}
' "${fdir}/openapi.json"
  checks=$((checks + 1))

  local ref_body="${VERIFY_STATE_DIR}/reference.html"
  code="$(curl -sS --max-time 15 -D "${fdir}/reference.headers.txt" -o "$ref_body" -w '%{http_code}' "${VERIFY_BASE_URL}/reference")"
  assert_status "GET /reference" "$code" "200" "$ref_body"
  rm -f "$ref_body"
  checks=$((checks + 1))

  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  feature: "system",
  status: "PASS",
  checks: Number(process.argv[2]),
  timestamp: process.argv[3],
}, null, 2) + "\n", "utf8");
' "${fdir}/result.json" "$checks" "$(utc_timestamp)"

  append_summary "$EVIDENCE_DIR" "system" "PASS" "$checks" "$fdir"
  log_info "PASS system (${checks} checks) -> ${fdir}"
}

drive_auth() {
  local fdir="${EVIDENCE_DIR}/auth-$(utc_compact)"
  mkdir -p "$fdir"
  local checks=0

  local cookies_dir="${VERIFY_STATE_DIR}/cookies"
  local user_cookie="${cookies_dir}/user.cookies"
  local admin_cookie="${cookies_dir}/admin.cookies"
  local signup_cookie="${cookies_dir}/signup-$(utc_compact).cookies"

  local code
  # 1. Unauthenticated /api/v1/me -> 401
  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/me" "${fdir}/unauthenticated-me.json")"
  assert_status "GET /api/v1/me (unauthenticated)" "$code" "401" "${fdir}/unauthenticated-me.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!d.error || d.error.code !== "UNAUTHORIZED" || !d.error.requestId) process.exit(1);
' "${fdir}/unauthenticated-me.json"
  checks=$((checks + 1))

  # 2. Sign-up disposable user (cookie stored strictly in private state dir, token redacted in evidence)
  local signup_email
  signup_email="$(printf 'verify-user-%s-%s@example.com' "$(utc_compact)" "$$" | tr '[:upper:]' '[:lower:]')"
  local signup_raw="${VERIFY_STATE_DIR}/signup-raw.json"
  local signup_payload
  signup_payload="$("${VERIFY_NODE_BIN}" -e 'process.stdout.write(JSON.stringify({ email: process.argv[1], password: "VerifyPassword123!", name: "Verify Signup User" }));' "$signup_email")"
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/auth/sign-up/email" "$signup_raw" \
    -H "Content-Type: application/json" \
    -c "$signup_cookie" \
    --data "$signup_payload")"
  chmod 600 "$signup_cookie" 2>/dev/null || true
  assert_status "POST /api/auth/sign-up/email" "$code" "200" "$signup_raw"
  redact_json_file "$signup_raw" "${fdir}/signup-redacted.json"
  rm -f "$signup_raw"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!d.user || d.user.email !== process.argv[2] || d.token !== "[REDACTED]") process.exit(1);
' "${fdir}/signup-redacted.json" "$signup_email"
  checks=$((checks + 1))

  # 3. Invalid credentials sign-in -> 401
  local bad_payload
  bad_payload="$("${VERIFY_NODE_BIN}" -e 'process.stdout.write(JSON.stringify({ email: process.argv[1], password: "WrongPassword999!" }));' "$SEED_USER_EMAIL")"
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/auth/sign-in/email" "${fdir}/invalid-signin.json" \
    -H "Content-Type: application/json" \
    --data "$bad_payload")"
  assert_status "POST /api/auth/sign-in/email (invalid password)" "$code" "401" "${fdir}/invalid-signin.json"
  checks=$((checks + 1))

  # 4. Sign in seeded user & seeded admin
  ensure_session_cookie "$SEED_USER_EMAIL" "$SEED_USER_PASSWORD" "$user_cookie"
  ensure_session_cookie "$SEED_ADMIN_EMAIL" "$SEED_ADMIN_PASSWORD" "$admin_cookie"
  checks=$((checks + 1))

  # 5. GET /api/v1/me as seeded user
  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/me" "${fdir}/me-user.json" -b "$user_cookie")"
  assert_status "GET /api/v1/me (user)" "$code" "200" "${fdir}/me-user.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.email !== process.argv[2] || d.role !== "user") process.exit(1);
' "${fdir}/me-user.json" "$SEED_USER_EMAIL"
  checks=$((checks + 1))

  # 6. Empty PATCH /api/v1/me {} -> 422
  code="$(http_request "PATCH" "${VERIFY_BASE_URL}/api/v1/me" "${fdir}/me-patch-empty.json" \
    -b "$user_cookie" \
    -H "Content-Type: application/json" \
    --data '{}')"
  assert_status "PATCH /api/v1/me (empty body)" "$code" "422" "${fdir}/me-patch-empty.json"
  checks=$((checks + 1))

  # 7. PATCH /api/v1/me name update + GET read-back + restore
  local patch_resp="${VERIFY_STATE_DIR}/me-patch-resp.json"
  code="$(http_request "PATCH" "${VERIFY_BASE_URL}/api/v1/me" "$patch_resp" \
    -b "$user_cookie" \
    -H "Content-Type: application/json" \
    --data '{"name":"Seed User Verified"}')"
  assert_status "PATCH /api/v1/me (update name)" "$code" "200" "$patch_resp"
  rm -f "$patch_resp"

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/me" "${fdir}/me-patch-readback.json" -b "$user_cookie")"
  assert_status "GET /api/v1/me (readback)" "$code" "200" "${fdir}/me-patch-readback.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.name !== "Seed User Verified") process.exit(1);
' "${fdir}/me-patch-readback.json"

  local restore_resp="${VERIFY_STATE_DIR}/me-restore-resp.json"
  code="$(http_request "PATCH" "${VERIFY_BASE_URL}/api/v1/me" "$restore_resp" \
    -b "$user_cookie" \
    -H "Content-Type: application/json" \
    --data '{"name":"Seed User"}')"
  assert_status "PATCH /api/v1/me (restore name)" "$code" "200" "$restore_resp"
  rm -f "$restore_resp"
  checks=$((checks + 1))

  # 8. RBAC isolation: signup user creates a task; standard user gets 404 on foreign ID and 403 on scope=all; admin gets 200 on both
  local foreign_task_body="${VERIFY_STATE_DIR}/foreign-task.json"
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/v1/tasks" "$foreign_task_body" \
    -b "$signup_cookie" \
    -H "Content-Type: application/json" \
    --data '{"name":"RBAC Isolated Foreign Task"}')"
  assert_status "POST /api/v1/tasks (signup user)" "$code" "201" "$foreign_task_body"
  local foreign_task_id
  foreign_task_id="$("${VERIFY_NODE_BIN}" -e 'const fs = require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).id);' "$foreign_task_body")"
  rm -f "$foreign_task_body"

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks/${foreign_task_id}" "${fdir}/rbac-foreign-404.json" -b "$user_cookie")"
  assert_status "GET /api/v1/tasks/:foreignId (standard user)" "$code" "404" "${fdir}/rbac-foreign-404.json"
  checks=$((checks + 1))

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks?scope=all" "${fdir}/rbac-user-scope-all-403.json" -b "$user_cookie")"
  assert_status "GET /api/v1/tasks?scope=all (standard user)" "$code" "403" "${fdir}/rbac-user-scope-all-403.json"
  checks=$((checks + 1))

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks?scope=all" "${fdir}/rbac-admin-scope-all-200.json" -b "$admin_cookie")"
  assert_status "GET /api/v1/tasks?scope=all (admin :any bypass)" "$code" "200" "${fdir}/rbac-admin-scope-all-200.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!Array.isArray(d.data) || !d.data.some(t => t.id === process.argv[2])) process.exit(1);
' "${fdir}/rbac-admin-scope-all-200.json" "$foreign_task_id"
  checks=$((checks + 1))

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks/${foreign_task_id}" "${fdir}/rbac-admin-foreign-200.json" -b "$admin_cookie")"
  assert_status "GET /api/v1/tasks/:foreignId (admin :any bypass)" "$code" "200" "${fdir}/rbac-admin-foreign-200.json"
  checks=$((checks + 1))

  # Clean up foreign task
  local del_body="${VERIFY_STATE_DIR}/foreign-task-del.txt"
  code="$(http_request "DELETE" "${VERIFY_BASE_URL}/api/v1/tasks/${foreign_task_id}" "$del_body" -b "$signup_cookie")"
  assert_status "DELETE /api/v1/tasks/:foreignId (cleanup)" "$code" "204" "$del_body"
  rm -f "$del_body" "$signup_cookie"

  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  feature: "auth",
  status: "PASS",
  checks: Number(process.argv[2]),
  timestamp: process.argv[3],
}, null, 2) + "\n", "utf8");
' "${fdir}/result.json" "$checks" "$(utc_timestamp)"

  append_summary "$EVIDENCE_DIR" "auth" "PASS" "$checks" "$fdir"
  log_info "PASS auth (${checks} checks) -> ${fdir}"
}

drive_tasks() {
  local fdir="${EVIDENCE_DIR}/tasks-$(utc_compact)"
  mkdir -p "$fdir"
  local checks=0

  local user_cookie="${VERIFY_STATE_DIR}/cookies/user.cookies"
  ensure_session_cookie "$SEED_USER_EMAIL" "$SEED_USER_PASSWORD" "$user_cookie"

  local code
  # 1. Create 3 tasks
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/v1/tasks" "${fdir}/create-1.json" \
    -b "$user_cookie" -H "Content-Type: application/json" --data '{"name":"Verify Task 1"}')"
  assert_status "POST /api/v1/tasks (#1)" "$code" "201" "${fdir}/create-1.json"
  local task1_id
  task1_id="$("${VERIFY_NODE_BIN}" -e 'const fs = require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).id);' "${fdir}/create-1.json")"

  local t2_body="${VERIFY_STATE_DIR}/task2.json"
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/v1/tasks" "$t2_body" \
    -b "$user_cookie" -H "Content-Type: application/json" --data '{"name":"Verify Task 2"}')"
  assert_status "POST /api/v1/tasks (#2)" "$code" "201" "$t2_body"
  local task2_id
  task2_id="$("${VERIFY_NODE_BIN}" -e 'const fs = require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).id);' "$t2_body")"
  rm -f "$t2_body"

  local t3_body="${VERIFY_STATE_DIR}/task3.json"
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/v1/tasks" "$t3_body" \
    -b "$user_cookie" -H "Content-Type: application/json" --data '{"name":"Verify Task 3"}')"
  assert_status "POST /api/v1/tasks (#3)" "$code" "201" "$t3_body"
  local task3_id
  task3_id="$("${VERIFY_NODE_BIN}" -e 'const fs = require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).id);' "$t3_body")"
  rm -f "$t3_body"
  checks=$((checks + 1))

  # 2. Empty PATCH {} -> 422
  code="$(http_request "PATCH" "${VERIFY_BASE_URL}/api/v1/tasks/${task1_id}" "${fdir}/patch-empty-422.json" \
    -b "$user_cookie" -H "Content-Type: application/json" --data '{}')"
  assert_status "PATCH /api/v1/tasks/:id (empty body)" "$code" "422" "${fdir}/patch-empty-422.json"
  checks=$((checks + 1))

  # 3. PATCH task1 + read-back GET
  code="$(http_request "PATCH" "${VERIFY_BASE_URL}/api/v1/tasks/${task1_id}" "${fdir}/patch-1.json" \
    -b "$user_cookie" -H "Content-Type: application/json" --data '{"name":"Verify Task 1 Updated","done":true}')"
  assert_status "PATCH /api/v1/tasks/:id" "$code" "200" "${fdir}/patch-1.json"

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks/${task1_id}" "${fdir}/get-1-after-patch.json" -b "$user_cookie")"
  assert_status "GET /api/v1/tasks/:id (readback)" "$code" "200" "${fdir}/get-1-after-patch.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.name !== "Verify Task 1 Updated" || d.done !== true) process.exit(1);
' "${fdir}/get-1-after-patch.json"
  checks=$((checks + 1))

  # 4. Keyset pagination (limit=2 -> cursor -> disjoint page 2)
  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks?limit=2" "${fdir}/list-page-1.json" -b "$user_cookie")"
  assert_status "GET /api/v1/tasks?limit=2 (page 1)" "$code" "200" "${fdir}/list-page-1.json"

  local next_cursor
  next_cursor="$("${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!Array.isArray(d.data) || d.data.length !== 2 || !d.meta || d.meta.hasMore !== true || !d.meta.nextCursor) {
  process.exit(1);
}
process.stdout.write(d.meta.nextCursor);
' "${fdir}/list-page-1.json")"

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks?limit=2&cursor=${next_cursor}" "${fdir}/list-page-2.json" -b "$user_cookie")"
  assert_status "GET /api/v1/tasks?limit=2&cursor=... (page 2)" "$code" "200" "${fdir}/list-page-2.json"

  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const p1 = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const p2 = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (!Array.isArray(p2.data) || p2.data.length < 1) process.exit(1);
const ids1 = new Set(p1.data.map(t => t.id));
for (const item of p2.data) {
  if (ids1.has(item.id)) process.exit(1);
}
' "${fdir}/list-page-1.json" "${fdir}/list-page-2.json"
  checks=$((checks + 1))

  # 5. Live SSE realtime stream (init + mutation -> update)
  local sse_file="${fdir}/sse-stream.txt"
  local sse_err="${VERIFY_STATE_DIR}/sse-curl.err"
  : > "$sse_file"
  curl -sS -N --max-time 12 -b "$user_cookie" "${VERIFY_BASE_URL}/api/v1/tasks/live" > "$sse_file" 2>"$sse_err" &
  local sse_pid="$!"

  local sse_waited=0
  local init_seen=0
  while [ "$sse_waited" -lt 50 ]; do
    if grep -q "event: init" "$sse_file" 2>/dev/null; then
      init_seen=1
      break
    fi
    sleep 0.1
    sse_waited=$((sse_waited + 1))
  done

  if [ "$init_seen" -ne 1 ]; then
    kill -TERM "$sse_pid" 2>/dev/null || true
    wait "$sse_pid" 2>/dev/null || true
    log_err "SSE stream did not emit 'event: init' within 5s"
    return 1
  fi

  local sse_task_body="${VERIFY_STATE_DIR}/task-sse.json"
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/v1/tasks" "$sse_task_body" \
    -b "$user_cookie" -H "Content-Type: application/json" --data '{"name":"Verify SSE Live Task"}')"
  assert_status "POST /api/v1/tasks (SSE trigger)" "$code" "201" "$sse_task_body"
  local sse_task_id
  sse_task_id="$("${VERIFY_NODE_BIN}" -e 'const fs = require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).id);' "$sse_task_body")"
  rm -f "$sse_task_body"

  sse_waited=0
  local update_seen=0
  while [ "$sse_waited" -lt 50 ]; do
    if grep -q "event: update" "$sse_file" 2>/dev/null && grep -q "$sse_task_id" "$sse_file" 2>/dev/null; then
      update_seen=1
      break
    fi
    sleep 0.1
    sse_waited=$((sse_waited + 1))
  done

  kill -TERM "$sse_pid" 2>/dev/null || true
  wait "$sse_pid" 2>/dev/null || true
  rm -f "$sse_err"

  if [ "$update_seen" -ne 1 ]; then
    log_err "SSE stream did not emit 'event: update' containing task ${sse_task_id} within 5s"
    return 1
  fi

  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const taskId = process.argv[2];
const frames = raw.split(/\r?\n\r?\n/).filter(Boolean);
let hasInit = false;
let hasUpdateWithTask = false;
for (const frame of frames) {
  let ev = "";
  let dataLines = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("event:")) ev = line.slice(6).trim();
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }
  if (!dataLines.length) continue;
  const payload = JSON.parse(dataLines.join("\n"));
  if (ev === "init" && Array.isArray(payload.data)) hasInit = true;
  if (ev === "update" && Array.isArray(payload.data) && payload.data.some(t => t.id === taskId && t.name === "Verify SSE Live Task")) {
    hasUpdateWithTask = true;
  }
}
if (!hasInit || !hasUpdateWithTask) process.exit(1);
' "$sse_file" "$sse_task_id"
  checks=$((checks + 1))

  # 6. Delete all created tasks and verify 404 on deleted task
  local del_tmp="${VERIFY_STATE_DIR}/task-del.txt"
  local tid
  for tid in "$task1_id" "$task2_id" "$task3_id" "$sse_task_id"; do
    code="$(http_request "DELETE" "${VERIFY_BASE_URL}/api/v1/tasks/${tid}" "$del_tmp" -b "$user_cookie")"
    assert_status "DELETE /api/v1/tasks/${tid}" "$code" "204" "$del_tmp"
  done
  rm -f "$del_tmp"

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/tasks/${task1_id}" "${fdir}/delete-verify-404.json" -b "$user_cookie")"
  assert_status "GET /api/v1/tasks/:id (after delete)" "$code" "404" "${fdir}/delete-verify-404.json"
  checks=$((checks + 1))

  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  feature: "tasks",
  status: "PASS",
  checks: Number(process.argv[2]),
  timestamp: process.argv[3],
}, null, 2) + "\n", "utf8");
' "${fdir}/result.json" "$checks" "$(utc_timestamp)"

  append_summary "$EVIDENCE_DIR" "tasks" "PASS" "$checks" "$fdir"
  log_info "PASS tasks (${checks} checks) -> ${fdir}"
}

drive_files() {
  local fdir="${EVIDENCE_DIR}/files-$(utc_compact)"
  mkdir -p "$fdir"
  local checks=0

  local user_cookie="${VERIFY_STATE_DIR}/cookies/user.cookies"
  ensure_session_cookie "$SEED_USER_EMAIL" "$SEED_USER_PASSWORD" "$user_cookie"

  local payload_file="${VERIFY_STATE_DIR}/verify-upload.txt"
  printf 'hono-open-api verify harness presigned upload payload (%s)\n' "$(utc_timestamp)" > "$payload_file"
  local payload_size
  payload_size="$(wc -c < "$payload_file" | tr -d ' ')"

  local code
  # 1. Presign upload
  local presign_raw="${VERIFY_STATE_DIR}/presign-raw.json"
  local presign_req
  presign_req="$("${VERIFY_NODE_BIN}" -e 'process.stdout.write(JSON.stringify({ originalName: "verify-proof.txt", mimeType: "text/plain", sizeBytes: Number(process.argv[1]) }));' "$payload_size")"
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/v1/files/presign" "$presign_raw" \
    -b "$user_cookie" -H "Content-Type: application/json" --data "$presign_req")"
  assert_status "POST /api/v1/files/presign" "$code" "201" "$presign_raw"
  redact_json_file "$presign_raw" "${fdir}/presign.json"

  local file_id
  file_id="$("${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!d.file || !d.file.id || d.file.status !== "pending" || !d.uploadUrl) process.exit(1);
process.stdout.write(d.file.id);
' "$presign_raw")"

  local upload_url
  upload_url="$("${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).uploadUrl);
' "$presign_raw")"
  rm -f "$presign_raw"
  checks=$((checks + 1))

  # 2. Signed PUT upload
  local put_resp="${VERIFY_STATE_DIR}/put-resp.txt"
  code="$(http_request "PUT" "$upload_url" "$put_resp" \
    -H "Content-Type: text/plain" \
    --data-binary "@${payload_file}")"
  assert_status "PUT <uploadUrl>" "$code" "200" "$put_resp"
  rm -f "$put_resp"
  checks=$((checks + 1))

  # 3. Complete upload
  code="$(http_request "POST" "${VERIFY_BASE_URL}/api/v1/files/${file_id}/complete" "${fdir}/complete.json" -b "$user_cookie")"
  assert_status "POST /api/v1/files/:id/complete" "$code" "200" "${fdir}/complete.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.id !== process.argv[2] || d.status !== "ready" || d.sizeBytes !== Number(process.argv[3])) process.exit(1);
' "${fdir}/complete.json" "$file_id" "$payload_size"
  checks=$((checks + 1))

  # 4. List files confirms ready file appears
  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/files" "${fdir}/list.json" -b "$user_cookie")"
  assert_status "GET /api/v1/files" "$code" "200" "${fdir}/list.json"
  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!Array.isArray(d.data) || !d.data.some(f => f.id === process.argv[2] && f.status === "ready")) process.exit(1);
' "${fdir}/list.json" "$file_id"
  checks=$((checks + 1))

  # 5. Signed download URL + exact byte match
  local url_raw="${VERIFY_STATE_DIR}/download-url-raw.json"
  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/files/${file_id}/url" "$url_raw" -b "$user_cookie")"
  assert_status "GET /api/v1/files/:id/url" "$code" "200" "$url_raw"
  redact_json_file "$url_raw" "${fdir}/download-url.json"
  local signed_download_url
  signed_download_url="$("${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!d.url || typeof d.expiresInSeconds !== "number") process.exit(1);
process.stdout.write(d.url);
' "$url_raw")"
  rm -f "$url_raw"

  code="$(http_request "GET" "$signed_download_url" "${fdir}/signed-url-download.txt")"
  assert_status "GET <signedDownloadUrl>" "$code" "200" "${fdir}/signed-url-download.txt"
  if ! cmp -s "$payload_file" "${fdir}/signed-url-download.txt"; then
    log_err "Signed URL downloaded bytes do not match uploaded payload"
    return 1
  fi
  checks=$((checks + 1))

  # 6. Proxy download + exact byte match
  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/files/${file_id}/download" "${fdir}/proxy-download.txt" -b "$user_cookie")"
  assert_status "GET /api/v1/files/:id/download" "$code" "200" "${fdir}/proxy-download.txt"
  if ! cmp -s "$payload_file" "${fdir}/proxy-download.txt"; then
    log_err "Proxy downloaded bytes do not match uploaded payload"
    return 1
  fi
  checks=$((checks + 1))

  # 7. Delete file + verify 404 on proxy and signed download URLs
  local del_tmp="${VERIFY_STATE_DIR}/file-del.txt"
  code="$(http_request "DELETE" "${VERIFY_BASE_URL}/api/v1/files/${file_id}" "$del_tmp" -b "$user_cookie")"
  assert_status "DELETE /api/v1/files/:id" "$code" "204" "$del_tmp"
  rm -f "$del_tmp"

  code="$(http_request "GET" "${VERIFY_BASE_URL}/api/v1/files/${file_id}/download" "${fdir}/delete-verify-404.json" -b "$user_cookie")"
  assert_status "GET /api/v1/files/:id/download (after delete)" "$code" "404" "${fdir}/delete-verify-404.json"

  local signed_after_del="${VERIFY_STATE_DIR}/signed-after-del.json"
  code="$(http_request "GET" "$signed_download_url" "$signed_after_del")"
  assert_status "GET <signedDownloadUrl> (after delete)" "$code" "404" "$signed_after_del"
  rm -f "$signed_after_del" "$payload_file"
  checks=$((checks + 1))

  "${VERIFY_NODE_BIN}" -e '
const fs = require("node:fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  feature: "files",
  status: "PASS",
  checks: Number(process.argv[2]),
  timestamp: process.argv[3],
}, null, 2) + "\n", "utf8");
' "${fdir}/result.json" "$checks" "$(utc_timestamp)"

  append_summary "$EVIDENCE_DIR" "files" "PASS" "$checks" "$fdir"
  log_info "PASS files (${checks} checks) -> ${fdir}"
}

cmd_drive() {
  local target="${1:-}"
  if [ -z "$target" ]; then
    log_err "Usage: verify.sh drive <system|auth|tasks|files|all>"
    exit 1
  fi

  require_cmd "$VERIFY_NODE_BIN"
  require_cmd curl
  load_state

  if ! is_pid_alive "${SERVER_PID:-}"; then
    log_err "Recorded API server (PID ${SERVER_PID:-unset}) is not running. Run 'verify.sh doctor' or relaunch."
    exit 1
  fi

  case "$target" in
    system)
      drive_system
      ;;
    auth)
      drive_auth
      ;;
    tasks)
      drive_tasks
      ;;
    files)
      drive_files
      ;;
    all)
      drive_system
      drive_auth
      drive_tasks
      drive_files
      log_info "All features passed. Summary: ${EVIDENCE_DIR}/summary.tsv"
      ;;
    *)
      log_err "Unknown feature '${target}'. Expected one of: system, auth, tasks, files, all"
      exit 1
      ;;
  esac
}

cmd_cleanup() {
  if [ ! -d "$VERIFY_STATE_DIR" ]; then
    log_info "Nothing to clean up (${VERIFY_STATE_DIR} does not exist)"
    return 0
  fi

  local recorded_evidence=""
  local recorded_pid=""
  local recorded_pgid=""
  local recorded_pg_container=""

  if [ -f "$STATE_FILE" ]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
    recorded_evidence="${EVIDENCE_DIR:-}"
    recorded_pid="${SERVER_PID:-}"
    recorded_pgid="${SERVER_PGID:-}"
    recorded_pg_container="${PG_CONTAINER_ID:-}"
  fi

  if [ -n "$recorded_pgid" ] || [ -n "$recorded_pid" ]; then
    log_info "Stopping recorded API server process group (PID=${recorded_pid}, PGID=${recorded_pgid})..."
    terminate_pgid "$recorded_pgid" "$recorded_pid"
  fi

  if [ -n "$recorded_pg_container" ]; then
    log_info "Removing ephemeral PostgreSQL container (${recorded_pg_container})..."
    docker rm -f -v "$recorded_pg_container" >/dev/null 2>&1 || true
  fi

  rm -rf "$VERIFY_STATE_DIR"
  log_info "Removed temporary state directory: ${VERIFY_STATE_DIR}"

  if [ -n "$recorded_evidence" ]; then
    log_info "Preserved evidence directory: ${recorded_evidence}"
  fi
}

cmd_help() {
  cat <<'EOF'
Usage: verify.sh <command> [args]

Commands:
  launch              Start an isolated API server + ephemeral PostgreSQL 17 container,
                      run migrations & seeding, and wait for GET /ready.
  doctor              Read-only check of recorded PID, PostgreSQL container, /health, and /ready.
  drive <feature>     Drive end-to-end verification for one feature or all:
                        system | auth | tasks | files | all
  cleanup             Stop only the recorded process group and ephemeral PostgreSQL container,
                      delete private state/cookies/temp storage, and preserve evidence.
  help                Show this help message.

Environment variables:
  VERIFY_HOST                Target host (default: 127.0.0.1)
  VERIFY_PORT                Target API port (default: 9999)
  VERIFY_DATABASE_URL        Optional disposable PostgreSQL 17 URL (skips Docker PG container)
  VERIFY_PG_IMAGE            Docker image for ephemeral PG (default: postgres:17-alpine)
  VERIFY_PG_PORT             Optional fixed localhost port for ephemeral PG
  VERIFY_STATE_DIR           Private 0700 state dir (default: $TMPDIR/verify-hono-open-api-state-$VERIFY_PORT)
  VERIFY_EVIDENCE_ROOT       Persistent evidence root (default: $TMPDIR/verify-hono-open-api-evidence)
  VERIFY_READY_TIMEOUT_SEC   Seconds to wait for /ready (default: 45)
  VERIFY_RATE_LIMIT_ENABLED  Enable/disable rate limiting on verify server (default: true)
EOF
}

main() {
  local cmd="${1:-help}"
  shift || true

  case "$cmd" in
    launch)
      cmd_launch "$@"
      ;;
    doctor)
      cmd_doctor "$@"
      ;;
    drive)
      cmd_drive "$@"
      ;;
    cleanup)
      cmd_cleanup "$@"
      ;;
    help|-h|--help)
      cmd_help
      ;;
    *)
      log_err "Unknown command: ${cmd}"
      cmd_help >&2
      exit 1
      ;;
  esac
}

main "$@"
