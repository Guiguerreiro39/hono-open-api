import { spawnSync } from "node:child_process";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";

import { parseEnv } from "@/env";
import { createAuthAdapter } from "@/infra/auth";
import { createDb } from "@/infra/db/client";
import { migrateDatabase } from "@/infra/db/migrate";
import { user as userTable } from "@/infra/db/schema";
import { DEFAULT_SEED_USERS, hasForceFlag, hasIfConfiguredFlag, seedDatabase } from "@/infra/db/seed";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const TSX_BIN = path.join(REPO_ROOT, "node_modules/.bin/tsx");
const SEED_CLI_PATH = path.join(REPO_ROOT, "src/infra/db/seed.ts");

function runSeedCli(args: string[], envOverrides: Record<string, string | undefined>) {
  // eslint-disable-next-line node/no-process-env -- CLI contract test isolates child env
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete childEnv[key];
    }
    else {
      childEnv[key] = value;
    }
  }
  return spawnSync(TSX_BIN, [SEED_CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: "utf8",
  });
}

describe("database seeding", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("parses --force and --if-configured CLI flags", () => {
    expect(hasForceFlag([])).toBe(false);
    expect(hasForceFlag(["--verbose"])).toBe(false);
    expect(hasForceFlag(["--force"])).toBe(true);

    expect(hasIfConfiguredFlag([])).toBe(false);
    expect(hasIfConfiguredFlag(["--force"])).toBe(false);
    expect(hasIfConfiguredFlag(["--if-configured"])).toBe(true);
  });

  it("refuses seeding in production unless force is true, even when SEED_ADMIN_* vars are present", async () => {
    const prodEnv = parseEnv({
      NODE_ENV: "production",
      DATABASE_URL: ":memory:",
      REDIS_URL: "redis://localhost:6379",
      BETTER_AUTH_SECRET: "a-very-long-and-secure-production-secret-32chars",
      BETTER_AUTH_URL: "https://api.example.com",
      S3_BUCKET: "prod-uploads",
      SEED_ADMIN_EMAIL: "ops-admin@example.com",
      SEED_ADMIN_PASSWORD: "OpsAdminPassword123!",
    });
    const { db, close } = createDb(prodEnv);
    cleanups.push(close);
    await migrateDatabase(db);
    const { auth } = createAuthAdapter(prodEnv, db);

    await expect(seedDatabase({ env: prodEnv, db, auth })).rejects.toThrow(/--force/);
    const rowsBefore = await db.select().from(userTable);
    expect(rowsBefore).toHaveLength(0);

    const forced = await seedDatabase({ env: prodEnv, db, auth, force: true });
    expect(forced.created).toEqual(DEFAULT_SEED_USERS.map(u => u.email));
    expect(forced.skipped).toEqual([]);
  });

  it("skips cleanly in --if-configured mode when SEED_ADMIN_* credentials are unset", async () => {
    const prodEnv = parseEnv({
      NODE_ENV: "production",
      DATABASE_URL: ":memory:",
      REDIS_URL: "redis://localhost:6379",
      BETTER_AUTH_SECRET: "a-very-long-and-secure-production-secret-32chars",
      BETTER_AUTH_URL: "https://api.example.com",
      S3_BUCKET: "prod-uploads",
    });
    const { db, close } = createDb(prodEnv);
    cleanups.push(close);
    await migrateDatabase(db);
    const { auth } = createAuthAdapter(prodEnv, db);

    const result = await seedDatabase({ env: prodEnv, db, auth, ifConfigured: true });
    expect(result).toEqual({ created: [], skipped: [] });

    const allUsers = await db.select().from(userTable);
    expect(allUsers).toHaveLength(0);
  });

  it("fails loudly in --if-configured mode when only one SEED_ADMIN_* credential is provided", async () => {
    const baseEnv = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:" });
    const { db, close } = createDb(baseEnv);
    cleanups.push(close);
    await migrateDatabase(db);
    const { auth } = createAuthAdapter(baseEnv, db);

    await expect(seedDatabase({
      env: { NODE_ENV: "production", SEED_ADMIN_EMAIL: "admin@example.com", SEED_ADMIN_PASSWORD: undefined },
      db,
      auth,
      ifConfigured: true,
    })).rejects.toThrow(/SEED_ADMIN_EMAIL.*SEED_ADMIN_PASSWORD/);

    await expect(seedDatabase({
      env: { NODE_ENV: "production", SEED_ADMIN_EMAIL: undefined, SEED_ADMIN_PASSWORD: "SuperSecretPassword123!" },
      db,
      auth,
      ifConfigured: true,
    })).rejects.toThrow(/SEED_ADMIN_EMAIL.*SEED_ADMIN_PASSWORD/);

    const allUsers = await db.select().from(userTable);
    expect(allUsers).toHaveLength(0);
  });

  it("idempotently seeds the configured admin in production under --if-configured without --force", async () => {
    const prodEnv = parseEnv({
      NODE_ENV: "production",
      DATABASE_URL: ":memory:",
      REDIS_URL: "redis://localhost:6379",
      BETTER_AUTH_SECRET: "a-very-long-and-secure-production-secret-32chars",
      BETTER_AUTH_URL: "https://api.example.com",
      S3_BUCKET: "prod-uploads",
      SEED_ADMIN_EMAIL: "Ops.Admin@Example.com",
      SEED_ADMIN_PASSWORD: "OpsAdminPassword123!",
    });
    const { db, close } = createDb(prodEnv);
    cleanups.push(close);
    await migrateDatabase(db);
    const { auth } = createAuthAdapter(prodEnv, db);

    const firstRun = await seedDatabase({ env: prodEnv, db, auth, ifConfigured: true });
    expect(firstRun).toEqual({ created: ["ops.admin@example.com"], skipped: [] });

    const secondRun = await seedDatabase({ env: prodEnv, db, auth, ifConfigured: true });
    expect(secondRun).toEqual({ created: [], skipped: ["ops.admin@example.com"] });

    const allUsers = await db.select().from(userTable);
    expect(allUsers).toHaveLength(1);
    expect(allUsers[0].email).toBe("ops.admin@example.com");
    expect(allUsers[0].role).toBe("admin");
    expect(allUsers[0].emailVerified).toBe(true);

    const signIn = await auth.api.signInEmail({
      body: {
        email: "ops.admin@example.com",
        password: "OpsAdminPassword123!",
      },
    });
    expect(signIn.user.email).toBe("ops.admin@example.com");
    expect(signIn.token).toBeTruthy();
  });

  it("handles --if-configured and production guard through the real seed CLI entrypoint", () => {
    const prodCliEnv = {
      NODE_ENV: "production",
      LOG_LEVEL: "info",
      DATABASE_URL: "postgresql://app:secret@postgres:5432/app",
      REDIS_URL: "redis://redis:6379",
      BETTER_AUTH_SECRET: "a-very-long-and-secure-production-secret-32chars",
      BETTER_AUTH_URL: "https://api.example.com",
      S3_BUCKET: "prod-uploads",
      SEED_ADMIN_EMAIL: undefined,
      SEED_ADMIN_PASSWORD: undefined,
    };

    const skipped = runSeedCli(["--if-configured"], prodCliEnv);
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).toContain("Skipping database seed");

    const partialEmailOnly = runSeedCli(["--if-configured"], {
      ...prodCliEnv,
      SEED_ADMIN_EMAIL: "ops@example.com",
    });
    expect(partialEmailOnly.status).toBe(1);
    expect(partialEmailOnly.stderr).toContain("SEED_ADMIN_PASSWORD");

    const partialPasswordOnly = runSeedCli(["--if-configured"], {
      ...prodCliEnv,
      SEED_ADMIN_PASSWORD: "OpsAdminPassword123!",
    });
    expect(partialPasswordOnly.status).toBe(1);
    expect(partialPasswordOnly.stderr).toContain("SEED_ADMIN_EMAIL");

    const refusedDefault = runSeedCli([], prodCliEnv);
    expect(refusedDefault.status).toBe(1);
    expect(`${refusedDefault.stdout}\n${refusedDefault.stderr}`).toContain("--force");
  });

  it("seeds admin and user idempotently with working Better Auth credentials", async () => {
    const env = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:" });
    const { db, close } = createDb(env);
    cleanups.push(close);
    await migrateDatabase(db);
    const { auth } = createAuthAdapter(env, db);

    const firstRun = await seedDatabase({ env, db, auth });
    expect(firstRun.created).toEqual(DEFAULT_SEED_USERS.map(u => u.email));
    expect(firstRun.skipped).toEqual([]);

    const secondRun = await seedDatabase({ env, db, auth });
    expect(secondRun.created).toEqual([]);
    expect(secondRun.skipped).toEqual(DEFAULT_SEED_USERS.map(u => u.email));

    const allUsers = await db.select().from(userTable);
    expect(allUsers).toHaveLength(DEFAULT_SEED_USERS.length);

    const [adminRow] = await db
      .select()
      .from(userTable)
      .where(eq(userTable.email, DEFAULT_SEED_USERS[0].email));
    expect(adminRow.role).toBe("admin");
    expect(adminRow.emailVerified).toBe(true);

    // Verify seeded credentials work for real Better Auth sign-in
    const signIn = await auth.api.signInEmail({
      body: {
        email: DEFAULT_SEED_USERS[0].email,
        password: DEFAULT_SEED_USERS[0].password,
      },
    });
    expect(signIn.user.email).toBe(DEFAULT_SEED_USERS[0].email);
    expect(signIn.token).toBeTruthy();
  });
});
