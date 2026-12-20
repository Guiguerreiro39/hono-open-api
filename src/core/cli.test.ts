import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { isDirectCliInvocation } from "./cli";

describe("isDirectCliInvocation", () => {
  it("matches direct and symlinked entrypoints against a module file URL", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cli-invocation-test-"));
    try {
      const targetFile = path.join(dir, "entry.js");
      const otherFile = path.join(dir, "other.js");
      const linkFile = path.join(dir, "entry-link.js");
      writeFileSync(targetFile, "// entry\n", "utf8");
      writeFileSync(otherFile, "// other\n", "utf8");
      symlinkSync(targetFile, linkFile);

      const metaUrl = pathToFileURL(realpathSync(targetFile)).href;

      expect(isDirectCliInvocation(metaUrl, targetFile)).toBe(true);
      expect(isDirectCliInvocation(metaUrl, linkFile)).toBe(true);
      expect(isDirectCliInvocation(metaUrl, otherFile)).toBe(false);
      expect(isDirectCliInvocation(metaUrl, path.join(dir, "missing.js"))).toBe(false);
      expect(isDirectCliInvocation(metaUrl, undefined)).toBe(false);
    }
    finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
