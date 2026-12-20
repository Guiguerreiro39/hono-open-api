import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createTestApp } from "../../tests/helpers/test-app";
import { dumpOpenAPISpec } from "./openapi-dump";

const REPO_ROOT = path.resolve(__dirname, "../..");

const EXPECTED_ROUTE_METHODS: Record<string, string[]> = {
  "/": ["get"],
  "/health": ["get"],
  "/ready": ["get"],
  "/api/v1/me": ["get", "patch"],
  "/api/v1/tasks": ["get", "post"],
  "/api/v1/tasks/live": ["get"],
  "/api/v1/tasks/{id}": ["get", "patch", "delete"],
  "/api/v1/files": ["get", "post"],
  "/api/v1/files/presign": ["post"],
  "/api/v1/files/{id}/complete": ["post"],
  "/api/v1/files/{id}/download": ["get"],
  "/api/v1/files/{id}/url": ["get"],
  "/api/v1/files/{id}": ["delete"],
};

describe("openapi Contract Dump", () => {
  it("dumps valid OpenAPI 3.1.0 JSON matching the real Composition Root without DB, Redis, S3, or listening ports", async () => {
    const dumped = await dumpOpenAPISpec();

    expect(dumped.openapi).toBe("3.1.0");
    expect(dumped.info).toEqual({
      title: "Hono OpenAPI Starter",
      version: "1.0.0",
    });
    expect(dumped.components?.securitySchemes).toEqual({
      bearerAuth: { type: "http", scheme: "bearer" },
      cookieAuth: { type: "apiKey", in: "cookie", name: "better-auth.session_token" },
    });

    const paths = dumped.paths ?? {};
    expect(Object.keys(paths).sort()).toEqual(Object.keys(EXPECTED_ROUTE_METHODS).sort());
    for (const [routePath, methods] of Object.entries(EXPECTED_ROUTE_METHODS)) {
      const pathItem = paths[routePath] as Record<string, unknown> | undefined;
      expect(pathItem).toBeDefined();
      for (const method of methods) {
        expect(pathItem).toHaveProperty(method);
      }
    }
    expect(paths).not.toHaveProperty("/metrics");

    const ctx = await createTestApp();
    try {
      const liveRes = await ctx.app.request("/doc");
      expect(liveRes.status).toBe(200);
      const liveDoc = await liveRes.json();
      expect(dumped).toEqual(liveDoc);
    }
    finally {
      await ctx.cleanup();
    }
  });

  it("exposes package.json openapi:dump script that emits formatted OpenAPI 3.1.0 JSON on stdout even under hostile production env vars", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.["openapi:dump"]).toBe("tsx src/scripts/openapi-dump.ts");

    const tsxBin = path.join(REPO_ROOT, "node_modules/.bin/tsx");
    const result = spawnSync(tsxBin, ["src/scripts/openapi-dump.ts"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        // eslint-disable-next-line node/no-process-env -- pass minimal PATH while overriding app env vars to hostile values
        PATH: process.env.PATH,
        NODE_ENV: "production",
        APP_NAME: "Ambient Override Must Not Leak",
        DATABASE_URL: "not-a-valid-url",
        REDIS_URL: "redis://127.0.0.1:1",
        STORAGE_DRIVER: "s3",
        BETTER_AUTH_SECRET: "short",
      },
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout).toContain("\n  \"openapi\": \"3.1.0\",");

    const parsed = JSON.parse(result.stdout) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, Record<string, unknown>>;
      components?: { securitySchemes?: Record<string, unknown> };
    };
    expect(parsed.openapi).toBe("3.1.0");
    expect(parsed.info.title).toBe("Hono OpenAPI Starter");
    expect(parsed.components?.securitySchemes).toHaveProperty("bearerAuth");
    expect(parsed.components?.securitySchemes).toHaveProperty("cookieAuth");
    expect(Object.keys(parsed.paths).sort()).toEqual(Object.keys(EXPECTED_ROUTE_METHODS).sort());
    expect(result.stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`);
  });

  it("verifies openapi:dump in CI verify job without committing a static openapi.json snapshot", () => {
    expect(existsSync(path.join(REPO_ROOT, "openapi.json"))).toBe(false);

    const ciYaml = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    const verifySection = ciYaml.split(/\r?\n {2}integration:/)[0] ?? "";

    expect(verifySection).toContain("openapi:dump");
    expect(verifySection).toContain("3.1.0");
    expect(verifySection).toContain("bearerAuth");
    expect(verifySection).toContain("cookieAuth");
    expect(verifySection).toContain("/api/v1/me");
    expect(verifySection).toContain("/api/v1/tasks");
    expect(verifySection).toContain("/api/v1/files");
  });
});
