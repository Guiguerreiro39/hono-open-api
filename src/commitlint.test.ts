import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const commitlintCliPath = require.resolve("@commitlint/cli/cli.js");
const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function runCommitlint(message: string) {
  return spawnSync(process.execPath, [commitlintCliPath], {
    input: message,
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

describe("commitlint CLI", () => {
  it.each([
    "feat(api): add thing\n",
    "fix: handle edge case\n",
    "chore(deps): bump hono\n",
  ])("accepts valid conventional commit message: %j", (message) => {
    const result = runCommitlint(message);
    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it.each([
    { label: "missing type", message: "add thing\n", rule: "type-empty" },
    { label: "sentence-case subject", message: "feat: Add thing\n", rule: "subject-case" },
    { label: "upper-case subject", message: "feat: ADD THING\n", rule: "subject-case" },
    { label: "unknown type", message: "unknown: add thing\n", rule: "type-enum" },
    { label: "header longer than 100 chars", message: `feat(api): ${"a".repeat(95)}\n`, rule: "header-max-length" },
  ])("rejects invalid commit message ($label)", ({ message, rule }) => {
    const result = runCommitlint(message);
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain(rule);
  });
});
