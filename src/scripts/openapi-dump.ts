import type { AuthPort } from "@/core/ports/auth";
import type { CachePort, ScopedCache } from "@/core/ports/cache";
import type { MetricsPort } from "@/core/ports/metrics";
import type { PubSubPort } from "@/core/ports/pubsub";
import type { QueuePort } from "@/core/ports/queue";
import type { RateLimiterPort } from "@/core/ports/rate-limit";
import type { StoragePort } from "@/core/ports/storage";
import type { PlatformDeps } from "@/core/types";
import type { FileRepository } from "@/modules/files/files.repository";
import type { TaskRepository } from "@/modules/tasks/tasks.repository";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { createApp } from "@/app";
import { createLogger } from "@/core/logger";
import { EnvSchema } from "@/env";

export interface OpenAPIDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
    [key: string]: unknown;
  };
  paths: Record<string, Record<string, unknown>>;
  components?: {
    securitySchemes?: Record<string, unknown>;
    schemas?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

function unsupportedStub(name: string): never {
  throw new Error(`Stub '${name}' is not available during OpenAPI Contract Dump`);
}

function createInertMetrics(): MetricsPort {
  return {
    recordHttpRequest: () => {},
    incSseConnection: () => {},
    decSseConnection: () => {},
    recordJob: () => {},
    recordCacheOp: () => {},
    recordRateLimit: () => {},
    render: async () => ({
      body: "",
      contentType: "text/plain; version=0.0.4; charset=utf-8",
    }),
  };
}

function createInertAuth(): AuthPort {
  return {
    getSession: async () => unsupportedStub("auth.getSession"),
    hasPermission: async () => unsupportedStub("auth.hasPermission"),
    updateProfile: async () => unsupportedStub("auth.updateProfile"),
    pruneExpired: async () => unsupportedStub("auth.pruneExpired"),
    handler: async () => unsupportedStub("auth.handler"),
  };
}

function createInertScopedCache(namespace: string): ScopedCache {
  return {
    get: async () => unsupportedStub(`cache(${namespace}).get`),
    set: async () => unsupportedStub(`cache(${namespace}).set`),
    del: async () => unsupportedStub(`cache(${namespace}).del`),
    getOrSet: async () => unsupportedStub(`cache(${namespace}).getOrSet`),
    invalidate: async () => unsupportedStub(`cache(${namespace}).invalidate`),
  };
}

function createInertCache(): CachePort {
  return {
    get: async () => unsupportedStub("cache.get"),
    set: async () => unsupportedStub("cache.set"),
    del: async () => unsupportedStub("cache.del"),
    getOrSet: async () => unsupportedStub("cache.getOrSet"),
    invalidateNamespace: async () => unsupportedStub("cache.invalidateNamespace"),
    ping: async () => unsupportedStub("cache.ping"),
    scoped: namespace => createInertScopedCache(namespace),
  };
}

function createInertRateLimiter(): RateLimiterPort {
  return {
    consume: async () => unsupportedStub("rateLimiter.consume"),
    middleware: () => async (_c, next) => {
      await next();
    },
    resetKey: async () => unsupportedStub("rateLimiter.resetKey"),
    close: async () => {},
  };
}

function createInertQueue(): QueuePort {
  return {
    enqueue: (async () => unsupportedStub("queue.enqueue")) as QueuePort["enqueue"],
    registerHandler: (() => unsupportedStub("queue.registerHandler")) as QueuePort["registerHandler"],
    upsertSchedule: (async () => unsupportedStub("queue.upsertSchedule")) as QueuePort["upsertSchedule"],
    removeSchedule: async () => unsupportedStub("queue.removeSchedule"),
    ping: async () => unsupportedStub("queue.ping"),
    close: async () => {},
  };
}

function createInertPubSub(): PubSubPort {
  return {
    publish: async () => unsupportedStub("pubsub.publish"),
    subscribe: async () => unsupportedStub("pubsub.subscribe"),
    close: async () => {},
  };
}

function createInertStorage(): StoragePort {
  return {
    put: async () => unsupportedStub("storage.put"),
    get: async () => unsupportedStub("storage.get"),
    head: async () => unsupportedStub("storage.head"),
    delete: async () => unsupportedStub("storage.delete"),
    getSignedPutUrl: async () => unsupportedStub("storage.getSignedPutUrl"),
    getSignedGetUrl: async () => unsupportedStub("storage.getSignedGetUrl"),
  };
}

function createInertTaskRepository(): TaskRepository {
  return {
    list: async () => unsupportedStub("taskRepository.list"),
    findById: async () => unsupportedStub("taskRepository.findById"),
    create: async () => unsupportedStub("taskRepository.create"),
    update: async () => unsupportedStub("taskRepository.update"),
    delete: async () => unsupportedStub("taskRepository.delete"),
  };
}

function createInertFileRepository(): FileRepository {
  return {
    list: async () => unsupportedStub("fileRepository.list"),
    findById: async () => unsupportedStub("fileRepository.findById"),
    create: async () => unsupportedStub("fileRepository.create"),
    update: async () => unsupportedStub("fileRepository.update"),
    delete: async () => unsupportedStub("fileRepository.delete"),
    findExpiredPending: async () => unsupportedStub("fileRepository.findExpiredPending"),
    deleteExpiredPending: async () => unsupportedStub("fileRepository.deleteExpiredPending"),
  };
}

function createStubAppDeps(): PlatformDeps & {
  taskRepository: TaskRepository;
  fileRepository: FileRepository;
} {
  const env = EnvSchema.parse({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
  });

  return {
    env,
    logger: createLogger(env),
    metrics: createInertMetrics(),
    auth: createInertAuth(),
    cache: createInertCache(),
    rateLimiter: createInertRateLimiter(),
    queue: createInertQueue(),
    pubsub: createInertPubSub(),
    storage: createInertStorage(),
    checkDb: async () => unsupportedStub("checkDb"),
    taskRepository: createInertTaskRepository(),
    fileRepository: createInertFileRepository(),
  };
}

export async function dumpOpenAPISpec(): Promise<OpenAPIDocument> {
  const app = createApp(createStubAppDeps());
  const response = await app.request("/doc");

  if (!response.ok) {
    throw new Error(`OpenAPI Contract Dump failed with HTTP ${response.status}`);
  }

  return await response.json() as OpenAPIDocument;
}

function isDirectCliInvocation(): boolean {
  const entrypoint = process.argv[1];
  if (!entrypoint) {
    return false;
  }
  try {
    return pathToFileURL(realpathSync(entrypoint)).href === import.meta.url;
  }
  catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") {
      return;
    }
    throw err;
  });

  try {
    const document = await dumpOpenAPISpec();
    process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  }
  catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
