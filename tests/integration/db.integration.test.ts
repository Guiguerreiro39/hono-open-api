import type { DatabaseConnection } from "@/infra/db/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseEnv } from "@/env";
import { createAuthAdapter } from "@/infra/auth";
import { createDb } from "@/infra/db/client";
import { migrateDatabase } from "@/infra/db/migrate";
import { createDrizzleFileRepository } from "@/infra/db/repositories/drizzle-file.repository";
import { createDrizzleTaskRepository } from "@/infra/db/repositories/drizzle-task.repository";
import {
  session as sessionTable,
  user as userTable,
  verification as verificationTable,
} from "@/infra/db/schema";
import { registerFileRepositoryContractSuite } from "../contracts/file-repository.contract";
import { registerTaskRepositoryContractSuite } from "../contracts/task-repository.contract";
import { getIntegrationEnv } from "./env";

const integrationEnv = getIntegrationEnv();
const DATABASE_URL = integrationEnv.DATABASE_URL;

let sharedConnection: DatabaseConnection | null = null;

async function truncateAllTables(connection: DatabaseConnection): Promise<void> {
  await connection.client.query(
    `TRUNCATE TABLE "files", "tasks", "session", "account", "verification", "user" RESTART IDENTITY CASCADE`,
  );
}

beforeAll(async () => {
  const env = parseEnv({ NODE_ENV: "test", LOG_LEVEL: "silent", DATABASE_URL });
  const connection = createDb(env);

  try {
    await connection.ping();
    await migrateDatabase(connection.db);
    await truncateAllTables(connection);
    sharedConnection = connection;
  }
  catch (err) {
    await connection.close().catch(() => {});
    throw new Error(
      `PostgreSQL integration test requires a reachable PostgreSQL 17 server at ${DATABASE_URL}. Start it with "docker compose up -d --wait postgres".`,
      { cause: err },
    );
  }
});

afterAll(async () => {
  if (sharedConnection) {
    await truncateAllTables(sharedConnection).catch(() => {});
    await sharedConnection.close();
    sharedConnection = null;
  }
});

describe("postgresql 17 node-postgres integration", () => {
  it("runs migrations, verifies PostgreSQL 17 server, and executes atomic db.transaction() rollbacks", async () => {
    const conn = sharedConnection!;
    await truncateAllTables(conn);

    await expect(conn.ping()).resolves.toBeUndefined();

    const version = await conn.client.query<{ server_version_num: string }>(
      "SHOW server_version_num",
    );
    expect(Number(version.rows[0]?.server_version_num)).toBeGreaterThanOrEqual(170000);

    await expect(
      conn.db.transaction(async (tx) => {
        await tx.insert(userTable).values({
          name: "PG Rollback",
          email: "pg-rollback@example.com",
        });
        throw new Error("rollback pg tx");
      }),
    ).rejects.toThrow("rollback pg tx");

    expect(await conn.db.select().from(userTable)).toHaveLength(0);

    const env = parseEnv({ NODE_ENV: "test", LOG_LEVEL: "silent", DATABASE_URL });
    const { port } = createAuthAdapter(env, conn.db);

    const [createdUser] = await conn.db
      .insert(userTable)
      .values({ name: "Prune Target", email: "prune@example.com" })
      .returning({ id: userTable.id });
    const past = new Date(Date.now() - 60_000);
    await conn.db.insert(sessionTable).values({
      userId: createdUser.id,
      token: `expired-${crypto.randomUUID()}`,
      expiresAt: past,
    });
    await conn.db.insert(verificationTable).values({
      identifier: "prune@example.com",
      value: "expired-code",
      expiresAt: past,
    });

    const pruned = await port.pruneExpired(new Date());
    expect(pruned).toEqual({ sessionsDeleted: 1, verificationsDeleted: 1 });
  });
});

registerTaskRepositoryContractSuite("drizzle-postgres", async () => {
  const conn = sharedConnection!;
  await truncateAllTables(conn);

  return {
    repository: createDrizzleTaskRepository(conn.db),
    createUser: async (label = "user") => {
      const [inserted] = await conn.db
        .insert(userTable)
        .values({
          name: `${label} User`,
          email: `${label}-${crypto.randomUUID()}@example.com`,
        })
        .returning({ id: userTable.id });
      return inserted.id;
    },
    deleteUser: async (userId: string) => {
      await conn.db.delete(userTable).where(eq(userTable.id, userId));
    },
    cleanup: async () => {
      await truncateAllTables(conn);
    },
  };
});

registerFileRepositoryContractSuite("drizzle-postgres", async () => {
  const conn = sharedConnection!;
  await truncateAllTables(conn);

  return {
    repository: createDrizzleFileRepository(conn.db),
    createUser: async (label = "user") => {
      const [inserted] = await conn.db
        .insert(userTable)
        .values({
          name: `${label} User`,
          email: `${label}-${crypto.randomUUID()}@example.com`,
        })
        .returning({ id: userTable.id });
      return inserted.id;
    },
    deleteUser: async (userId: string) => {
      await conn.db.delete(userTable).where(eq(userTable.id, userId));
    },
    cleanup: async () => {
      await truncateAllTables(conn);
    },
  };
});
