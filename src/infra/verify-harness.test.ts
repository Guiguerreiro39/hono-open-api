import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SKILL_DIR = path.join(REPO_ROOT, ".agents/skills/verify-hono-open-api");
const FEATURES_DIR = path.join(SKILL_DIR, "features");
const SCRIPT_PATH = path.join(SKILL_DIR, "scripts/verify.sh");

function extractH2Headings(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .filter(line => line.startsWith("## "))
    .map(line => line.slice(3).trim());
}

function runVerifyScript(args: string[], envAssignments: Record<string, string> = {}) {
  const assignments = Object.entries(envAssignments)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(" ");
  const cmd = assignments.length > 0
    ? `${assignments} /bin/bash "$1" "\${@:2}"`
    : `/bin/bash "$1" "\${@:2}"`;

  return spawnSync("/bin/bash", ["-c", cmd, "_", SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

describe("verify-hono-open-api skill and feature map", () => {
  it("defines SKILL.md with valid YAML frontmatter and all required sections", () => {
    const skillPath = path.join(SKILL_DIR, "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);

    const content = readFileSync(skillPath, "utf8");
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
    expect(frontmatterMatch).not.toBeNull();
    const frontmatter = frontmatterMatch?.[1] ?? "";
    expect(frontmatter).toMatch(/^name:\s*verify-hono-open-api$/m);
    expect(frontmatter).toMatch(/^description:\s*\S.+$/m);

    const headings = extractH2Headings(content);
    for (const required of ["Launch", "Doctor", "Drive", "Evidence", "Cleanup", "Helpers"]) {
      expect(headings, `missing SKILL.md section: ## ${required}`).toContain(required);
    }

    expect(content).toContain(".agents/skills/verify-hono-open-api/scripts/verify.sh");
    expect(content).toContain("features/README.md");
  });

  it("indexes all four feature docs with the exact four required H2 sections in order", () => {
    const indexPath = path.join(FEATURES_DIR, "README.md");
    expect(existsSync(indexPath)).toBe(true);

    const indexContent = readFileSync(indexPath, "utf8");
    const expectedFeatures = ["system", "auth", "tasks", "files"] as const;

    for (const feature of expectedFeatures) {
      expect(indexContent).toContain(`./${feature}.md`);

      const featurePath = path.join(FEATURES_DIR, `${feature}.md`);
      expect(existsSync(featurePath), `missing feature doc: ${feature}.md`).toBe(true);

      const featureContent = readFileSync(featurePath, "utf8");
      expect(featureContent).toMatch(/^# .+\n\n.+/);
      expect(extractH2Headings(featureContent)).toEqual([
        "Sub-features",
        "How to get to it (user POV)",
        "Driving it with verify.sh",
        "Gotchas",
      ]);
      expect(featureContent).toContain("Preconditions:");
    }
  });
});

describe("verify.sh Bash 3.2 contract and safety invariants", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("is executable, passes /bin/bash -n, and avoids Bash 4+, GNU-only, and pkill/killall patterns", () => {
    expect(existsSync(SCRIPT_PATH)).toBe(true);
    expect(() => accessSync(SCRIPT_PATH, constants.X_OK)).not.toThrow();

    const syntaxCheck = spawnSync("/bin/bash", ["-n", SCRIPT_PATH], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(syntaxCheck.status, syntaxCheck.stderr).toBe(0);

    const script = readFileSync(SCRIPT_PATH, "utf8");
    expect(script).toMatch(/^#!\/usr\/bin\/env bash\n/);
    expect(script).toContain("set -euo pipefail");

    // Guard against Bash 4+ and non-portable GNU/Linux-only patterns
    expect(script).not.toMatch(/\bdeclare\s+-[A-Za-z]*A/);
    expect(script).not.toMatch(/\bmapfile\b/);
    expect(script).not.toMatch(/\breadarray\b/);
    expect(script).not.toMatch(/\$\{[^}]*(,,|\^\^)\}/);
    expect(script).not.toMatch(/\bdate\s+-I/);
    expect(script).not.toMatch(/\bsed\s+-i\b/);
    expect(script).not.toMatch(/\bsetsid\b/);

    // Cleanup must kill only the recorded PGID, never by process name
    expect(script).not.toMatch(/\bpkill\b/);
    expect(script).not.toMatch(/\bkillall\b/);
  });

  it("supports help and rejects unknown subcommands with non-zero exit", () => {
    const helpRes = runVerifyScript(["help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("launch");
    expect(helpRes.stdout).toContain("doctor");
    expect(helpRes.stdout).toContain("drive");
    expect(helpRes.stdout).toContain("cleanup");

    const badRes = runVerifyScript(["nonexistent-cmd"]);
    expect(badRes.status).not.toBe(0);
  });

  it("keeps doctor strictly read-only and fails cleanly when no harness instance is running", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "verify-harness-test-"));
    tempDirs.push(tmpRoot);
    const stateDir = path.join(tmpRoot, "state");
    const evidenceRoot = path.join(tmpRoot, "evidence");

    const res = runVerifyScript(["doctor"], {
      VERIFY_STATE_DIR: stateDir,
      VERIFY_EVIDENCE_ROOT: evidenceRoot,
    });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("No active verification state found");
    expect(existsSync(stateDir)).toBe(false);
    expect(existsSync(evidenceRoot)).toBe(false);
  });

  it("refuses launch when the target API port is already answering", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "verify-harness-port-"));
    tempDirs.push(tmpRoot);
    const stateDir = path.join(tmpRoot, "state");
    const evidenceRoot = path.join(tmpRoot, "evidence");

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }

      const res = runVerifyScript(["launch"], {
        VERIFY_HOST: "127.0.0.1",
        VERIFY_PORT: String(address.port),
        VERIFY_STATE_DIR: stateDir,
        VERIFY_EVIDENCE_ROOT: evidenceRoot,
      });

      expect(res.status).not.toBe(0);
      expect(`${res.stdout}\n${res.stderr}`).toMatch(/already|in use|listening|refusing/i);
      expect(existsSync(path.join(stateDir, "state.env"))).toBe(false);
    }
    finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("cleanup terminates only the recorded PGID, removes state dir, and preserves evidence", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "verify-harness-cleanup-"));
    tempDirs.push(tmpRoot);
    const stateDir = path.join(tmpRoot, "state");
    const evidenceDir = path.join(tmpRoot, "evidence", "run-1");
    mkdirSync(path.join(stateDir, "cookies"), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(stateDir, "storage"), { recursive: true, mode: 0o700 });
    mkdirSync(evidenceDir, { recursive: true });

    const proofFile = path.join(evidenceDir, "summary.tsv");
    writeFileSync(proofFile, "2026-01-01T00:00:00Z\tsystem\tPASS\t6\t/tmp/proof\n", "utf8");

    const spawned = spawnSync(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process"); const c = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" }); c.unref(); process.stdout.write(String(c.pid));`,
      ],
      { encoding: "utf8" },
    );
    expect(spawned.status).toBe(0);
    const pid = Number(spawned.stdout.trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);

    try {
      const stateLines = [
        `VERIFY_RUN_ID='run-1'`,
        `VERIFY_BASE_URL='http://127.0.0.1:19999'`,
        `VERIFY_HOST='127.0.0.1'`,
        `VERIFY_PORT='19999'`,
        `SERVER_PID='${pid}'`,
        `SERVER_PGID='${pid}'`,
        `PG_CONTAINER_ID=''`,
        `PG_CONTAINER_NAME=''`,
        `STORAGE_DIR='${path.join(stateDir, "storage")}'`,
        `SERVER_LOG='${path.join(stateDir, "server.log")}'`,
        `EVIDENCE_DIR='${evidenceDir}'`,
      ].join("\n");
      writeFileSync(
        path.join(stateDir, "state.env"),
        `${stateLines}\n`,
        { mode: 0o600 },
      );

      const res = runVerifyScript(["cleanup"], {
        VERIFY_STATE_DIR: stateDir,
        VERIFY_EVIDENCE_ROOT: path.join(tmpRoot, "evidence"),
      });

      expect(res.status, res.stderr).toBe(0);
      expect(existsSync(stateDir)).toBe(false);
      expect(existsSync(proofFile)).toBe(true);
      expect(readFileSync(proofFile, "utf8")).toContain("PASS");

      // Verify dummy PGID is actually dead
      let alive = true;
      try {
        process.kill(-pid, 0);
      }
      catch {
        alive = false;
      }
      expect(alive).toBe(false);

      // Calling cleanup a second time is idempotent
      const secondRes = runVerifyScript(["cleanup"], {
        VERIFY_STATE_DIR: stateDir,
        VERIFY_EVIDENCE_ROOT: path.join(tmpRoot, "evidence"),
      });
      expect(secondRes.status).toBe(0);
    }
    finally {
      try {
        process.kill(-pid, "SIGKILL");
      }
      catch {
        // Already terminated
      }
    }
  });
});

describe("verification harness documentation and glossary", () => {
  it("documents Verification Harness in ADR-0011, AGENTS.md, and GLOSSARY.md", () => {
    const adr0011 = readFileSync(path.join(REPO_ROOT, "docs/adr/0011-testing-strategy-and-contract-suites.md"), "utf8");
    const agentsMd = readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
    const glossary = readFileSync(path.join(REPO_ROOT, "GLOSSARY.md"), "utf8");

    expect(adr0011).toContain("Verification Harness");
    expect(adr0011).toContain("verify-hono-open-api");

    expect(agentsMd).toContain("verify-hono-open-api");
    expect(agentsMd).toContain("Verification Harness");

    expect(glossary).toContain("**Verification Harness**:");
    expect(glossary).toContain("verify-hono-open-api");
  });
});
