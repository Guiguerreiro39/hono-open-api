import { describe, expect, it } from "vitest";

import { timingSafeEqualString } from "@/core/crypto";

describe("timingSafeEqualString", () => {
  it("returns true for equal strings including empty and unicode values", () => {
    expect(timingSafeEqualString("", "")).toBe(true);
    expect(timingSafeEqualString("secret-token", "secret-token")).toBe(true);
    expect(timingSafeEqualString("café-🚀-αβγ", "café-🚀-αβγ")).toBe(true);
  });

  it("returns false for unequal strings, differing lengths, and unicode mismatches", () => {
    expect(timingSafeEqualString("secret-token", "secret-tokeN")).toBe(false);
    expect(timingSafeEqualString("short", "much-longer-secret")).toBe(false);
    expect(timingSafeEqualString("", "non-empty")).toBe(false);
    expect(timingSafeEqualString("non-empty", "")).toBe(false);
    expect(timingSafeEqualString("café-🚀", "cafe-🚀")).toBe(false);
    expect(timingSafeEqualString("🚀", "🛸")).toBe(false);
  });
});
