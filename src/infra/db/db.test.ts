import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BadRequestError, ConflictError, ValidationError } from "@/core/errors";
import { parseEnv } from "@/env";
import { createContainer } from "@/infra/container";
import { createDb } from "@/infra/db/client";
import { normalizeDbError } from "@/infra/db/errors";
import { timestamps, uuidPk } from "@/infra/db/helpers";
import { migrateDatabase } from "@/infra/db/migrate";
import { user as userTable } from "@/infra/db/schema";

describe("database kernel", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs baseline PostgreSQL migrations on :memory: PGlite and probes via ping", async () => {
    const env = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:" });
    const { db, client, ping, close } = createDb(env);

    await migrateDatabase(db);
    await expect(ping()).resolves.toBeUndefined();

    const tables = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('user', 'session', 'account', 'verification', 'tasks', 'files')
       ORDER BY table_name`,
    );
    expect(tables.rows.map(row => row.table_name)).toEqual([
      "account",
      "files",
      "session",
      "tasks",
      "user",
      "verification",
    ]);

    const migrationsTable = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations'`,
    );
    expect(migrationsTable.rows.map(row => row.table_name)).toEqual(["__drizzle_migrations"]);

    const userColumns = await client.query<{ column_name: string; data_type: string; datetime_precision: number | null }>(
      `SELECT column_name, data_type, datetime_precision
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'user'`,
    );
    const userColByName = new Map(userColumns.rows.map(row => [row.column_name, row]));
    expect(userColByName.get("id")?.data_type).toBe("text");
    expect(userColByName.get("email_verified")?.data_type).toBe("boolean");
    expect(userColByName.get("banned")?.data_type).toBe("boolean");
    expect(userColByName.get("ban_expires")).toMatchObject({
      data_type: "timestamp with time zone",
      datetime_precision: 3,
    });
    expect(userColByName.get("created_at")).toMatchObject({
      data_type: "timestamp with time zone",
      datetime_precision: 3,
    });
    expect(userColByName.get("updated_at")).toMatchObject({
      data_type: "timestamp with time zone",
      datetime_precision: 3,
    });

    const sessionColumns = await client.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'session'`,
    );
    expect(sessionColumns.rows.map(row => row.column_name)).toContain("impersonated_by");

    const tasksColumns = await client.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'tasks'
       ORDER BY ordinal_position`,
    );
    expect(tasksColumns.rows.map(row => row.column_name)).toEqual([
      "id",
      "name",
      "done",
      "user_id",
      "created_at",
      "updated_at",
    ]);
    expect(tasksColumns.rows.find(row => row.column_name === "done")?.data_type).toBe("boolean");

    const filesColumns = await client.query<{ column_name: string; data_type: string; datetime_precision: number | null }>(
      `SELECT column_name, data_type, datetime_precision
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'files'`,
    );
    const fileColByName = new Map(filesColumns.rows.map(row => [row.column_name, row]));
    expect(fileColByName.get("status")?.data_type).toBe("text");
    expect(fileColByName.get("expires_at")).toMatchObject({
      data_type: "timestamp with time zone",
      datetime_precision: 3,
    });

    const tasksFks = await client.query<{
      column_name: string;
      foreign_table_name: string;
      foreign_column_name: string;
      delete_rule: string;
    }>(
      `SELECT
         kcu.column_name,
         ccu.table_name AS foreign_table_name,
         ccu.column_name AS foreign_column_name,
         rc.delete_rule
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       JOIN information_schema.referential_constraints rc
         ON tc.constraint_name = rc.constraint_name AND tc.table_schema = rc.constraint_schema
       JOIN information_schema.constraint_column_usage ccu
         ON rc.unique_constraint_name = ccu.constraint_name AND rc.unique_constraint_schema = ccu.table_schema
       WHERE tc.constraint_type = 'FOREIGN KEY'
         AND tc.table_schema = 'public'
         AND tc.table_name = 'tasks'`,
    );
    expect(tasksFks.rows).toEqual(expect.arrayContaining([
      {
        column_name: "user_id",
        foreign_table_name: "user",
        foreign_column_name: "id",
        delete_rule: "CASCADE",
      },
    ]));

    await close();
    expect(client.closed).toBe(true);
    await expect(ping()).rejects.toThrow();
  });

  it("supports uuidPk, snake_case casing, timestamptz(3) columns, $onUpdate, and PG constraint errors", async () => {
    const sampleParents = pgTable("sample_parents", {
      id: uuidPk(),
      slug: text().notNull().unique(),
      ...timestamps(),
    });

    const sampleChildren = pgTable("sample_children", {
      id: uuidPk(),
      parentId: text()
        .notNull()
        .references(() => sampleParents.id),
      title: text().notNull(),
      ...timestamps(),
    });

    const env = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:" });
    const { db, client, close } = createDb(env);

    try {
      await client.query(`
        CREATE TABLE sample_parents (
          id TEXT PRIMARY KEY NOT NULL,
          slug TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ(3) DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMPTZ(3) DEFAULT NOW() NOT NULL
        )
      `);
      await client.query(`
        CREATE TABLE sample_children (
          id TEXT PRIMARY KEY NOT NULL,
          parent_id TEXT NOT NULL REFERENCES sample_parents(id),
          title TEXT NOT NULL,
          created_at TIMESTAMPTZ(3) DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMPTZ(3) DEFAULT NOW() NOT NULL
        )
      `);

      const [inserted] = await db.insert(sampleParents).values({ slug: "alpha" }).returning();
      expect(inserted.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(inserted.createdAt).toBeInstanceOf(Date);
      expect(inserted.updatedAt).toBeInstanceOf(Date);

      await new Promise(resolve => setTimeout(resolve, 10));
      const [updated] = await db
        .update(sampleParents)
        .set({ slug: "alpha-2" })
        .where(eq(sampleParents.id, inserted.id))
        .returning();

      expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(inserted.updatedAt.getTime());

      let uniqueErr: unknown;
      try {
        await db.insert(sampleParents).values({ slug: "alpha-2" });
      }
      catch (err) {
        uniqueErr = err;
      }
      expect(normalizeDbError(uniqueErr)).toBeInstanceOf(ConflictError);

      let fkErr: unknown;
      try {
        await db.insert(sampleChildren).values({ parentId: "non-existent", title: "child" });
      }
      catch (err) {
        fkErr = err;
      }
      expect(normalizeDbError(fkErr)).toBeInstanceOf(BadRequestError);
    }
    finally {
      await close();
    }
  });

  it("commits and atomically rolls back multi-step writes via db.transaction()", async () => {
    const env = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:" });
    const { db, close } = createDb(env);

    try {
      await migrateDatabase(db);

      await expect(
        db.transaction(async (tx) => {
          await tx.insert(userTable).values({
            name: "Rolled Back User",
            email: "rollback@example.com",
          });
          throw new Error("abort transaction");
        }),
      ).rejects.toThrow("abort transaction");

      const afterRollback = await db.select().from(userTable);
      expect(afterRollback).toHaveLength(0);

      await db.transaction(async (tx) => {
        await tx.insert(userTable).values({
          name: "Committed User",
          email: "commit@example.com",
        });
      });

      const afterCommit = await db.select().from(userTable);
      expect(afterCommit).toHaveLength(1);
      expect(afterCommit[0].email).toBe("commit@example.com");
    }
    finally {
      await close();
    }
  });

  it("lazily initializes PGlite so constructing and closing a Container under fake timers never hangs", async () => {
    vi.useFakeTimers();

    const env = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:", LOG_LEVEL: "silent" });
    const container = createContainer(env);

    expect(container.client.closed).toBe(false);
    await container.close();
    expect(container.client.closed).toBe(true);
    await expect(container.checkDb()).rejects.toThrow(/closed/i);
  });

  it("marks PGlite client closed synchronously on unawaited close() so ping fails immediately", async () => {
    const env = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:" });
    const { client, ping } = createDb(env);

    await ping();
    const closePromise = client.close();

    expect(client.closed).toBe(true);
    await expect(ping()).rejects.toThrow(/closed/i);
    await closePromise;
  });

  it("throws a clear error when :memory: is requested and @electric-sql/pglite is unavailable", () => {
    const env = parseEnv({ NODE_ENV: "test", DATABASE_URL: ":memory:" });

    const missingModule = (code: string) => () => {
      const err = new Error(`Cannot find module '@electric-sql/pglite'`) as Error & { code: string };
      err.code = code;
      throw err;
    };

    expect(() => createDb(env, { requireModule: missingModule("MODULE_NOT_FOUND") })).toThrow(
      /@electric-sql\/pglite.*postgresql:\/\//i,
    );
    expect(() => createDb(env, { requireModule: missingModule("ERR_MODULE_NOT_FOUND") })).toThrow(
      /@electric-sql\/pglite.*postgresql:\/\//i,
    );
  });

  it("normalizes PostgreSQL constraint error codes cleanly", () => {
    expect(normalizeDbError({ code: "23505" })).toBeInstanceOf(ConflictError);
    expect(normalizeDbError({ code: "23503" })).toBeInstanceOf(BadRequestError);
    expect(normalizeDbError({ code: "23502" })).toBeInstanceOf(ValidationError);
    expect(normalizeDbError({ code: "23514" })).toBeInstanceOf(ValidationError);

    const wrappedCause = Object.assign(new Error("drizzle wrapper"), {
      cause: { code: "23505" },
    });
    expect(normalizeDbError(wrappedCause)).toBeInstanceOf(ConflictError);

    const generic = new Error("connection lost");
    expect(normalizeDbError(generic)).toBe(generic);
  });
});
