import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type { Env } from "@/env";
import { createRequire } from "node:module";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema";

export type AppSchema = typeof schema;
export type AppDatabase = NodePgDatabase<AppSchema>;

export interface DatabaseClient {
  readonly closed: boolean;
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: T[] }>;
  close: () => Promise<void>;
}

export interface DatabaseConnection {
  db: AppDatabase;
  client: DatabaseClient;
  ping: () => Promise<void>;
  close: () => Promise<void>;
}

export interface CreateDbOptions {
  requireModule?: (id: string) => unknown;
}

interface PgliteConstructorOptions {
  loadDataDir?: Blob;
  relaxedDurability?: boolean;
}

interface PgliteInstanceLike {
  readonly waitReady: Promise<void>;
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    params?: unknown[],
    options?: unknown,
  ) => Promise<{ rows: T[] }>;
  exec: (query: string, options?: unknown) => Promise<unknown>;
  transaction: <T>(callback: (tx: unknown) => Promise<T>) => Promise<T>;
  dumpDataDir?: (compression?: "none" | "gzip" | "auto") => Promise<Blob>;
  close: () => Promise<void>;
}

type PgliteConstructor = new (options?: PgliteConstructorOptions) => PgliteInstanceLike;

interface PgliteDriverModules {
  PGlite: PgliteConstructor;
  drizzle: (config: { client: unknown; schema: AppSchema; casing: "snake_case" }) => AppDatabase;
}

interface PgliteTemplateCacheEntry {
  blob: Blob | null;
  pending: Promise<Blob> | null;
}

const defaultRequire = createRequire(import.meta.url);
const pgliteTemplateCache = new WeakMap<PgliteConstructor, PgliteTemplateCacheEntry>();

function getTemplateCacheEntry(PGlite: PgliteConstructor): PgliteTemplateCacheEntry {
  let entry = pgliteTemplateCache.get(PGlite);
  if (!entry) {
    entry = { blob: null, pending: null };
    pgliteTemplateCache.set(PGlite, entry);
  }
  return entry;
}

function loadPgliteModules(requireModule: (id: string) => unknown): PgliteDriverModules {
  try {
    const pgliteMod = requireModule("@electric-sql/pglite") as {
      PGlite: PgliteConstructor;
    };
    const drizzlePgliteMod = requireModule("drizzle-orm/pglite") as {
      drizzle: (config: { client: unknown; schema: AppSchema; casing: "snake_case" }) => AppDatabase;
    };
    return {
      PGlite: pgliteMod.PGlite,
      drizzle: drizzlePgliteMod.drizzle,
    };
  }
  catch (err) {
    const code = err && typeof err === "object" && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
    if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
      throw new Error(
        "DATABASE_URL=':memory:' requires dev dependency '@electric-sql/pglite', which is unavailable in production installs. Provide a postgresql:// connection string instead.",
        { cause: err },
      );
    }
    throw err;
  }
}

function createLazyPgliteConnection(options?: CreateDbOptions): DatabaseConnection {
  const { PGlite, drizzle: drizzlePglite } = loadPgliteModules(options?.requireModule ?? defaultRequire);
  const templateCache = getTemplateCacheEntry(PGlite);

  let instance: PgliteInstanceLike | null = null;
  let instancePromise: Promise<PgliteInstanceLike> | null = null;
  let isClosed = false;
  let closePromise: Promise<void> | null = null;

  const bootstrapInstance = async (loadDataDir?: Blob): Promise<PgliteInstanceLike> => {
    const created = loadDataDir
      ? new PGlite({ loadDataDir, relaxedDurability: true })
      : new PGlite({ relaxedDurability: true });
    await created.waitReady;
    if (isClosed) {
      await created.close().catch(() => {});
      throw new Error("Database connection is closed");
    }
    instance = created;
    return created;
  };

  const ensureReadyInstance = (): Promise<PgliteInstanceLike> => {
    if (isClosed) {
      return Promise.reject(new Error("Database connection is closed"));
    }
    if (instance) {
      return Promise.resolve(instance);
    }
    if (!instancePromise) {
      instancePromise = (async () => {
        if (templateCache.blob) {
          return bootstrapInstance(templateCache.blob);
        }

        if (templateCache.pending) {
          const blob = await templateCache.pending.catch(() => null);
          if (isClosed) {
            throw new Error("Database connection is closed");
          }
          return bootstrapInstance(blob ?? undefined);
        }

        const fresh = new PGlite({ relaxedDurability: true });
        const pendingDump = fresh.waitReady.then(async () => {
          if (typeof fresh.dumpDataDir === "function") {
            const blob = await fresh.dumpDataDir("none");
            templateCache.blob = blob;
            return blob;
          }
          throw new Error("PGlite instance does not support dumpDataDir");
        });
        templateCache.pending = pendingDump;

        try {
          await pendingDump;
        }
        catch {
          await fresh.waitReady;
        }
        finally {
          if (templateCache.pending === pendingDump) {
            templateCache.pending = null;
          }
        }

        if (isClosed) {
          await fresh.close().catch(() => {});
          throw new Error("Database connection is closed");
        }

        instance = fresh;
        return fresh;
      })().catch((err) => {
        instancePromise = null;
        throw err;
      });
    }
    return instancePromise.then((ready) => {
      if (isClosed) {
        throw new Error("Database connection is closed");
      }
      return ready;
    });
  };

  const close = (): Promise<void> => {
    isClosed = true;
    if (!instance && !instancePromise) {
      return Promise.resolve();
    }
    if (!closePromise) {
      closePromise = (async () => {
        const resolved = instance ?? (await instancePromise?.catch(() => null));
        if (resolved) {
          await resolved.close();
        }
      })();
    }
    return closePromise;
  };

  const client: DatabaseClient = {
    get closed() {
      return isClosed;
    },
    query: async <T extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ) => {
      const pglite = await ensureReadyInstance();
      return pglite.query<T>(text, values);
    },
    close,
  };

  const lazyPgliteProxy = new Proxy({} as PgliteInstanceLike, {
    get(_target, prop) {
      if (prop === "closed") {
        return isClosed;
      }
      if (prop === "close") {
        return close;
      }
      if (prop === "query") {
        return async (text: string, params?: unknown[], queryOptions?: unknown) => {
          const pglite = await ensureReadyInstance();
          return pglite.query(text, params, queryOptions);
        };
      }
      if (prop === "exec") {
        return async (text: string, execOptions?: unknown) => {
          const pglite = await ensureReadyInstance();
          return pglite.exec(text, execOptions);
        };
      }
      if (prop === "transaction") {
        return async <T>(callback: (tx: unknown) => Promise<T>) => {
          const pglite = await ensureReadyInstance();
          return pglite.transaction(callback);
        };
      }
      if (prop === "waitReady") {
        return ensureReadyInstance().then(() => undefined);
      }
      if (!instance) {
        return undefined;
      }
      const value = Reflect.get(instance, prop, instance);
      return typeof value === "function" ? value.bind(instance) : value;
    },
  });

  const db = drizzlePglite({
    client: lazyPgliteProxy,
    schema,
    casing: "snake_case",
  });

  return {
    db,
    client,
    ping: async () => {
      await client.query("SELECT 1");
    },
    close,
  };
}

function createNodePgConnection(databaseUrl: string): DatabaseConnection {
  const pool = new Pool({ connectionString: databaseUrl });
  // Prevent unhandled EventEmitter errors on idle client disconnects; active queries/pings still reject.
  pool.on("error", () => {});

  let isClosed = false;
  let closePromise: Promise<void> | null = null;

  const close = (): Promise<void> => {
    isClosed = true;
    if (!closePromise) {
      closePromise = pool.end();
    }
    return closePromise;
  };

  const client: DatabaseClient = {
    get closed() {
      return isClosed || pool.ended;
    },
    query: async <T extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ) => {
      if (isClosed || pool.ended) {
        throw new Error("Database connection is closed");
      }
      const result = await pool.query<T>(text, values);
      return { rows: result.rows };
    },
    close,
  };

  const db = drizzle({
    client: pool,
    schema,
    casing: "snake_case",
  });

  return {
    db,
    client,
    ping: async () => {
      await client.query("SELECT 1");
    },
    close,
  };
}

export function createDb(
  env: Pick<Env, "DATABASE_URL">,
  options?: CreateDbOptions,
): DatabaseConnection {
  if (env.DATABASE_URL === ":memory:") {
    return createLazyPgliteConnection(options);
  }
  return createNodePgConnection(env.DATABASE_URL);
}
