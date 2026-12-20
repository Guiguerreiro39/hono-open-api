import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

function runPrepareInFixture(options: {
  gitKind: "dir" | "file" | "none";
  lefthookExitCode?: number;
}) {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
    scripts?: { prepare?: string };
  };
  const prepareScript = pkg.scripts?.prepare;
  if (!prepareScript) {
    throw new Error("package.json scripts.prepare is missing");
  }

  const root = mkdtempSync(path.join(os.tmpdir(), "hono-prepare-test-"));
  try {
    const repoDir = path.join(root, "repo");
    const binDir = path.join(root, "bin");
    const markerPath = path.join(root, "lefthook.args");
    mkdirSync(repoDir);
    mkdirSync(binDir);

    if (options.gitKind === "dir") {
      mkdirSync(path.join(repoDir, ".git"));
    }
    else if (options.gitKind === "file") {
      writeFileSync(path.join(repoDir, ".git"), "gitdir: /tmp/main/.git/worktrees/feature\n");
    }

    const fakeLefthook = path.join(binDir, "lefthook");
    const exitCode = options.lefthookExitCode ?? 0;
    writeFileSync(
      fakeLefthook,
      `#!/bin/sh\nprintf '%s' "$*" > "${markerPath}"\nexit ${exitCode}\n`,
    );
    chmodSync(fakeLefthook, 0o755);

    const result = spawnSync("sh", ["-c", prepareScript], {
      cwd: repoDir,
      env: { PATH: `${binDir}:/usr/bin:/bin` },
      encoding: "utf8",
    });

    return {
      status: result.status,
      invoked: existsSync(markerPath),
      args: existsSync(markerPath) ? readFileSync(markerPath, "utf8") : "",
    };
  }
  finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("workflow baseline", () => {
  it("pins Node 24 in root .node-version matching package.json engines", () => {
    const nodeVersionPath = path.join(REPO_ROOT, ".node-version");
    expect(existsSync(nodeVersionPath)).toBe(true);

    const pinned = readFileSync(nodeVersionPath, "utf8").trim();
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      engines?: { node?: string };
    };

    expect(pinned).toBe("24");
    expect(pkg.engines?.node).toBe(">=24");
  });

  it("installs lefthook when .git is a directory or worktree file and skips cleanly without .git", () => {
    const standardClone = runPrepareInFixture({ gitKind: "dir" });
    expect(standardClone.status).toBe(0);
    expect(standardClone.invoked).toBe(true);
    expect(standardClone.args).toBe("install");

    const worktree = runPrepareInFixture({ gitKind: "file" });
    expect(worktree.status).toBe(0);
    expect(worktree.invoked).toBe(true);
    expect(worktree.args).toBe("install");

    const dockerBuild = runPrepareInFixture({ gitKind: "none" });
    expect(dockerBuild.status).toBe(0);
    expect(dockerBuild.invoked).toBe(false);

    const failedLefthook = runPrepareInFixture({ gitKind: "file", lefthookExitCode: 1 });
    expect(failedLefthook.status).toBe(0);
    expect(failedLefthook.invoked).toBe(true);
  });

  it("documents backend Coding Standards and defines the term in GLOSSARY.md", () => {
    const standardsPath = path.join(REPO_ROOT, "CODING_STANDARDS.md");
    expect(existsSync(standardsPath)).toBe(true);

    const standards = readFileSync(standardsPath, "utf8");
    expect(standards).toMatch(/persisted[- ]JSON/i);
    expect(standards).toMatch(/read\/write/i);
    expect(standards).toMatch(/bounded concurrency/i);
    expect(standards).toMatch(/cancellation|AbortSignal/i);
    expect(standards).toMatch(/quota.*lock|reservation symmetry/i);
    expect(standards).toMatch(/optimistic.*run-identity|run-identity predicate/i);
    expect(standards).toMatch(/domain-vs-adapter|metric reconciliation/i);

    const agents = readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
    expect(agents).toContain("CODING_STANDARDS.md");

    const glossary = readFileSync(path.join(REPO_ROOT, "GLOSSARY.md"), "utf8");
    expect(glossary).toMatch(/^\*\*Coding Standards\*\*:/m);
    expect(glossary).toContain("CODING_STANDARDS.md");
  });

  it("hardens issue-tracker docs with --json queries, --jq .body export, REST PR PATCH, and native sub-issues/dependencies", () => {
    const tracker = readFileSync(path.join(REPO_ROOT, "docs/agents/issue-tracker.md"), "utf8");

    expect(tracker).toContain("--json number,title,body,labels,comments");
    expect(tracker).toContain("--jq .body");
    expect(tracker).toMatch(/gh api -X PATCH\s+repos\/\{owner\}\/\{repo\}\/pulls\//);
    expect(tracker).toContain("sub_issues");
    expect(tracker).toContain("dependencies/blocked_by");
    expect(tracker).toContain("issue_dependencies_summary.blocked_by");
  });

  it("documents offline Corepack fallbacks, parallel worktree Vitest worker caps, and valid doc links in AGENTS.md", () => {
    const agents = readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");

    expect(agents).toMatch(/Corepack/i);
    expect(agents).toMatch(/offline|COREPACK_ENABLE_NETWORK=0/i);
    expect(agents).toMatch(/worktree/i);
    expect(agents).toMatch(/--maxWorkers/);

    for (const ref of [
      "CODING_STANDARDS.md",
      "GLOSSARY.md",
      "docs/agents/issue-tracker.md",
      "docs/agents/triage-labels.md",
      "docs/agents/domain.md",
      "docs/architecture.md",
      "docs/development.md",
      "docs/adr",
    ]) {
      expect(agents, `AGENTS.md should reference ${ref}`).toContain(ref);
      expect(existsSync(path.join(REPO_ROOT, ref)), `referenced doc missing: ${ref}`).toBe(true);
    }
  });
});
