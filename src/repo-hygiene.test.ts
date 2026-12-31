import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

describe("repo hygiene", () => {
  it("configures lefthook pre-push to pass git ref lines over stdin", () => {
    const content = readRepoFile("lefthook.yml");
    const prePushSection = content.split(/^pre-push:\s*$/m)[1] ?? "";

    expect(prePushSection).toContain("files: echo scripts/check-branch-push.sh");
    expect(prePushSection).toContain("use_stdin: true");
    expect(prePushSection).toContain("run: bash {files}");
  });

  it("passes --ignore-scripts in Dockerfile prod-deps stage", () => {
    const content = readRepoFile("Dockerfile");
    const prodDepsStage = content
      .split(/^(?=FROM\s)/m)
      .find(stage => /^FROM\s+\S+\s+AS\s+prod-deps\b/m.test(stage)) ?? "";

    expect(prodDepsStage).toContain("--ignore-scripts");
  });

  it("ignores .worktrees/ in .gitignore", () => {
    const lines = readRepoFile(".gitignore").split(/\r?\n/);

    expect(lines).toContain(".worktrees/");
  });

  it("provides an executable, syntactically valid scripts/worktree.sh that manages symlinked worktrees", () => {
    const scriptPath = path.join(REPO_ROOT, "scripts/worktree.sh");
    accessSync(scriptPath, constants.X_OK);
    execFileSync("bash", ["-n", scriptPath], { stdio: "pipe" });

    const helpOutput = execFileSync(scriptPath, ["--help"], { encoding: "utf8" });
    expect(helpOutput).toContain("add");
    expect(helpOutput).toContain("detach");
    expect(helpOutput).toContain("rm");

    const tempRepo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hono-worktree-test-")));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: tempRepo, encoding: "utf8" }).trim();

      git("init", "-b", "master");
      git("config", "user.name", "Test User");
      git("config", "user.email", "test@example.com");
      writeFileSync(path.join(tempRepo, "README.md"), "# test\n");
      git("add", "README.md");
      git("commit", "-m", "init");

      const rootNodeModules = path.join(tempRepo, "node_modules");
      mkdirSync(rootNodeModules);
      writeFileSync(path.join(rootNodeModules, ".marker"), "keep-me\n");

      // Invalid slugs must be rejected
      for (const badSlug of ["", "../escape", "foo/bar", "a..b"]) {
        expect(() =>
          execFileSync(scriptPath, ["detach", badSlug], { cwd: tempRepo, stdio: "pipe" }),
        ).toThrow();
      }

      // add with omitted slug derives safe slug by replacing "/" with "-"
      execFileSync(scriptPath, ["add", "feat/demo", "HEAD"], { cwd: tempRepo, stdio: "pipe" });
      const addedWt = path.join(tempRepo, ".worktrees", "feat-demo");
      expect(existsSync(addedWt)).toBe(true);
      expect(
        execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: addedWt, encoding: "utf8" }).trim(),
      ).toBe("feat/demo");
      const addedNodeModules = path.join(addedWt, "node_modules");
      expect(lstatSync(addedNodeModules).isSymbolicLink()).toBe(true);
      expect(readlinkSync(addedNodeModules)).toBe(rootNodeModules);

      // detach invoked from inside a linked worktree still targets main repo root
      execFileSync(scriptPath, ["detach", "spike-1", "HEAD"], { cwd: addedWt, stdio: "pipe" });
      const detachedWt = path.join(tempRepo, ".worktrees", "spike-1");
      expect(existsSync(detachedWt)).toBe(true);
      expect(() =>
        execFileSync("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: detachedWt, stdio: "pipe" }),
      ).toThrow();
      const detachedNodeModules = path.join(detachedWt, "node_modules");
      expect(lstatSync(detachedNodeModules).isSymbolicLink()).toBe(true);
      expect(readlinkSync(detachedNodeModules)).toBe(rootNodeModules);

      // add existing branch with explicit slug warns that [base] is ignored
      git("branch", "feat/existing", "HEAD");
      const existingAdd = spawnSync(scriptPath, ["add", "feat/existing", "HEAD", "existing-copy"], {
        cwd: tempRepo,
        encoding: "utf8",
      });
      expect(existingAdd.status).toBe(0);
      expect(existingAdd.stderr).toContain("ignoring base");
      const existingCopyWt = path.join(tempRepo, ".worktrees", "existing-copy");
      expect(existsSync(existingCopyWt)).toBe(true);
      expect(
        execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: existingCopyWt, encoding: "utf8" }).trim(),
      ).toBe("feat/existing");
      expect(lstatSync(path.join(existingCopyWt, "node_modules")).isSymbolicLink()).toBe(true);

      // rm refuses to delete an unregistered directory or its node_modules symlink
      const fakeWt = path.join(tempRepo, ".worktrees", "not-a-worktree");
      mkdirSync(fakeWt, { recursive: true });
      const fakeNodeModules = path.join(fakeWt, "node_modules");
      symlinkSync(rootNodeModules, fakeNodeModules);
      const fakeRm = spawnSync(scriptPath, ["rm", "not-a-worktree"], {
        cwd: tempRepo,
        encoding: "utf8",
      });
      expect(fakeRm.status).not.toBe(0);
      expect(existsSync(fakeWt)).toBe(true);
      expect(lstatSync(fakeNodeModules).isSymbolicLink()).toBe(true);
      expect(readlinkSync(fakeNodeModules)).toBe(rootNodeModules);

      // rm removes worktrees cleanly while preserving root node_modules
      execFileSync(scriptPath, ["rm", "feat-demo", "spike-1", "existing-copy"], {
        cwd: tempRepo,
        stdio: "pipe",
      });
      expect(existsSync(addedWt)).toBe(false);
      expect(existsSync(detachedWt)).toBe(false);
      expect(existsSync(existingCopyWt)).toBe(false);
      expect(readFileSync(path.join(rootNodeModules, ".marker"), "utf8")).toBe("keep-me\n");
    }
    finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });
});
