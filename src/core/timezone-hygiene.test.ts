import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { normalizeTimeZone } from "./timezone";

const SRC_DIR = path.resolve(process.cwd(), "src");
const TIMEZONE_HELPER_PATH = path.resolve(SRC_DIR, "core/timezone.ts");

function collectSourceFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    }
    else if (
      entry.isFile()
      && entry.name.endsWith(".ts")
      && !entry.name.endsWith(".test.ts")
      && !entry.name.endsWith(".d.ts")
      && path.resolve(fullPath) !== TIMEZONE_HELPER_PATH
    ) {
      files.push(fullPath);
    }
  }

  return files;
}

function isIntlDateTimeFormatExpression(expr: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== "DateTimeFormat") {
    return false;
  }

  if (ts.isIdentifier(expr.expression) && expr.expression.text === "Intl") {
    return true;
  }

  return (
    ts.isPropertyAccessExpression(expr.expression)
    && ts.isIdentifier(expr.expression.expression)
    && expr.expression.expression.text === "globalThis"
    && expr.expression.name.text === "Intl"
  );
}

function isNormalizeTimeZoneCall(expr: ts.Expression): boolean {
  return (
    ts.isCallExpression(expr)
    && ts.isIdentifier(expr.expression)
    && expr.expression.text === "normalizeTimeZone"
  );
}

function findUnsafeTimeZoneUsages(source: string, fileName = "fixture.ts"): string[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];

  function visit(node: ts.Node): void {
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node))
      && isIntlDateTimeFormatExpression(node.expression)
      && node.arguments
      && node.arguments.length >= 2
    ) {
      const optionsArg = node.arguments[1];
      if (ts.isObjectLiteralExpression(optionsArg)) {
        for (const prop of optionsArg.properties) {
          if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "timeZone") {
            const { line } = sourceFile.getLineAndCharacterOfPosition(prop.getStart(sourceFile));
            violations.push(`${fileName}:${line + 1} (${prop.getText(sourceFile)})`);
          }
          else if (
            ts.isPropertyAssignment(prop)
            && ((ts.isIdentifier(prop.name) && prop.name.text === "timeZone")
              || (ts.isStringLiteral(prop.name) && prop.name.text === "timeZone"))
            && !isNormalizeTimeZoneCall(prop.initializer)
          ) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(prop.getStart(sourceFile));
            violations.push(`${fileName}:${line + 1} (${prop.getText(sourceFile)})`);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

describe("normalizeTimeZone", () => {
  it("accepts valid IANA timezones and returns their canonical identifier", () => {
    expect(normalizeTimeZone("UTC")).toBe("UTC");
    expect(normalizeTimeZone("utc")).toBe("UTC");
    expect(normalizeTimeZone("America/New_York")).toBe("America/New_York");
    expect(normalizeTimeZone("Europe/Lisbon")).toBe("Europe/Lisbon");
  });

  it("trims surrounding whitespace from valid timezones", () => {
    expect(normalizeTimeZone("  Europe/Lisbon  ")).toBe("Europe/Lisbon");
    expect(normalizeTimeZone("\tAmerica/New_York\n")).toBe("America/New_York");
  });

  it("returns fallback for null, undefined, and empty strings", () => {
    expect(normalizeTimeZone(null)).toBe("UTC");
    expect(normalizeTimeZone(undefined)).toBe("UTC");
    expect(normalizeTimeZone("")).toBe("UTC");
    expect(normalizeTimeZone("   ")).toBe("UTC");
  });

  it("returns fallback for invalid timezone strings", () => {
    expect(normalizeTimeZone("Mars/Olympus_Mons")).toBe("UTC");
    expect(normalizeTimeZone("Not/A_Zone")).toBe("UTC");
  });

  it("uses a valid custom fallback and trims it", () => {
    expect(normalizeTimeZone("Mars/Olympus_Mons", "America/New_York")).toBe("America/New_York");
    expect(normalizeTimeZone(null, "  Europe/Lisbon ")).toBe("Europe/Lisbon");
  });

  it("falls back to UTC when both input and custom fallback are invalid", () => {
    expect(normalizeTimeZone("Mars/Olympus_Mons", "Venus/Maxwell_Montes")).toBe("UTC");
    expect(normalizeTimeZone(undefined, "   ")).toBe("UTC");
  });
});

describe("timezone hygiene scanner", () => {
  it("flags raw timeZone usages and allows normalizeTimeZone calls", () => {
    const unsafeSample = [
      "const tz = 'Europe/Lisbon';",
      "const a = Intl.DateTimeFormat('en-US', { timeZone: tz });",
      "const b = new Intl.DateTimeFormat('en-US', { timeZone });",
      "const c = Intl.DateTimeFormat('en-US', {",
      "  'timeZone': 'Mars/Olympus_Mons',",
      "});",
      "const d = globalThis.Intl.DateTimeFormat('en-US', { timeZone: tz });",
    ].join("\n");

    const unsafeViolations = findUnsafeTimeZoneUsages(unsafeSample, "unsafe.ts");
    expect(unsafeViolations).toHaveLength(4);
    expect(unsafeViolations[0]).toContain("unsafe.ts:2");
    expect(unsafeViolations[1]).toContain("unsafe.ts:3");
    expect(unsafeViolations[2]).toContain("unsafe.ts:5");
    expect(unsafeViolations[3]).toContain("unsafe.ts:7");

    const safeSample = [
      "const tz = 'Europe/Lisbon';",
      "const a = Intl.DateTimeFormat('en-US', { timeZone: normalizeTimeZone(tz) });",
      "const b = new Intl.DateTimeFormat('en-US', { timeZone: normalizeTimeZone(tz, 'UTC') });",
      "// Intl.DateTimeFormat('en-US', { timeZone: tz })",
      "const doc = \"Intl.DateTimeFormat('en-US', { timeZone: tz })\";",
    ].join("\n");

    expect(findUnsafeTimeZoneUsages(safeSample, "safe.ts")).toEqual([]);
  });

  it("ensures every non-test src file normalizes timeZone in Intl.DateTimeFormat", () => {
    const files = collectSourceFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const relativePath = path.relative(process.cwd(), file);
      violations.push(...findUnsafeTimeZoneUsages(content, relativePath));
    }

    expect(violations).toEqual([]);
  });
});
