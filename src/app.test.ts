import type { FileRepository } from "@/modules/files/files.repository";
import type { TaskRepository } from "@/modules/tasks/tasks.repository";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { createRoute, z } from "@hono/zod-openapi";
import { hc } from "hono/client";
import { requestId } from "hono/request-id";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createApp,
  createRequestTimeoutMiddleware,
  DEFAULT_REQUEST_TIMEOUT_MS,
  EXTENDED_REQUEST_TIMEOUT_MS,
  EXTENDED_TIMEOUT_PATH_PATTERNS,
  STREAMING_PATH_PATTERNS,
} from "@/app";
import { createErrorHandler } from "@/core/errors";
import { createRouter } from "@/core/http";
import { createLogger } from "@/core/logger";
import { AUTH_SECURITY } from "@/core/openapi";
import { createUploadRateLimiter } from "@/core/rate-limit";
import { parseEnv } from "@/env";
import { NoopMetricsAdapter, PromMetricsAdapter } from "@/infra/observability";
import { BullMQQueueAdapter, MemoryQueueAdapter } from "@/infra/queue";
import {
  MemoryPubSubAdapter,
  RedisPubSubAdapter,
} from "@/infra/realtime";
import {
  MemoryCacheAdapter,
  MemoryRateLimiterAdapter,
  RedisCacheAdapter,
  RedisRateLimiterAdapter,
} from "@/infra/redis";
import { createMemoryStorageAdapter } from "@/infra/storage/memory";
import { createSseReader } from "../tests/helpers/sse";
import { createTestApp } from "../tests/helpers/test-app";

function collectTsFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    }
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

const stubTaskRepository: TaskRepository = {
  list: async () => ({ data: [], meta: { nextCursor: null, hasMore: false } }),
  findById: async () => null,
  create: async () => {
    throw new Error("Not implemented");
  },
  update: async () => null,
  delete: async () => false,
};

const stubFileRepository: FileRepository = {
  list: async () => ({ data: [], meta: { nextCursor: null, hasMore: false } }),
  findById: async () => null,
  create: async () => {
    throw new Error("Not implemented");
  },
  update: async () => null,
  delete: async () => false,
  findExpiredPending: async () => [],
  deleteExpiredPending: async () => [],
};

describe("createApp global middleware stack", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("propagates valid X-Request-Id, replaces invalid ones, and enforces secureHeaders + CORS", async () => {
    const ctx = await createTestApp({
      CORS_ORIGINS: "http://localhost:3000,https://allowed.example.com",
    });
    cleanups.push(ctx.cleanup);

    const validRes = await ctx.app.request("/health", {
      headers: {
        "X-Request-Id": "valid-req_123",
        "Origin": "https://allowed.example.com",
      },
    });
    expect(validRes.status).toBe(200);
    expect(validRes.headers.get("X-Request-Id")).toBe("valid-req_123");
    expect(validRes.headers.get("Access-Control-Allow-Origin")).toBe("https://allowed.example.com");
    expect(validRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(validRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const invalidIdRes = await ctx.app.request("/missing-route", {
      headers: {
        "X-Request-Id": "bad id with spaces!",
        "Origin": "https://evil.example.com",
      },
    });
    expect(invalidIdRes.status).toBe(404);
    const generatedId = invalidIdRes.headers.get("X-Request-Id");
    expect(generatedId).toBeTruthy();
    expect(generatedId).not.toBe("bad id with spaces!");
    expect(invalidIdRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(await invalidIdRes.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Not found",
        requestId: generatedId,
      },
    });
  });

  it("rejects request bodies larger than 1 MB with 413 canonical error envelope", async () => {
    const ctx = await createTestApp();
    cleanups.push(ctx.cleanup);

    const oversizedBody = "x".repeat(1024 * 1024 + 1);
    const res = await ctx.app.request("/not-found-post", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-Request-Id": "req-too-large",
      },
      body: oversizedBody,
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body exceeds 1 MB limit",
        requestId: "req-too-large",
      },
    });
  });

  it("times out slow requests at 30s with 408 canonical error envelope", async () => {
    vi.useFakeTimers();

    const env = parseEnv({ NODE_ENV: "test", READINESS_TIMEOUT_MS: 60_000 });
    const ac = new AbortController();
    const app = createApp({
      env,
      logger: createLogger(env),
      metrics: new NoopMetricsAdapter(),
      auth: {
        getSession: async () => null,
        hasPermission: async () => false,
        updateProfile: async () => {
          throw new Error("Not implemented");
        },
        pruneExpired: async () => ({ sessionsDeleted: 0, verificationsDeleted: 0 }),
        handler: async () => new Response("Not implemented", { status: 501 }),
      },
      cache: new MemoryCacheAdapter(),
      rateLimiter: new MemoryRateLimiterAdapter(),
      queue: new MemoryQueueAdapter({ logger: createLogger(env) }),
      pubsub: new MemoryPubSubAdapter(),
      taskRepository: stubTaskRepository,
      fileRepository: stubFileRepository,
      checkDb: () => new Promise(() => {}),
      storage: createMemoryStorageAdapter({ signingSecret: env.STORAGE_SIGNING_SECRET }),
      isShuttingDown: () => false,
      shutdownSignal: ac.signal,
    });
    cleanups.push(async () => {
      ac.abort();
    });

    const responsePromise = app.request("/ready", {
      headers: { "X-Request-Id": "req-timeout" },
    });

    await vi.advanceTimersByTimeAsync(30_000);
    const res = await responsePromise;

    expect(res.status).toBe(408);
    expect(await res.json()).toEqual({
      error: {
        code: "REQUEST_TIMEOUT",
        message: "Request timeout",
        requestId: "req-timeout",
      },
    });
  });

  it("preserves AppType inference for hc<AppType> and exports typed AUTH_SECURITY", async () => {
    expect(AUTH_SECURITY).toEqual([
      { bearerAuth: [] },
      { cookieAuth: [] },
    ]);

    const protectedRoute = createRoute({
      method: "get",
      path: "/protected",
      security: AUTH_SECURITY,
      responses: {
        200: {
          description: "OK",
          content: { "application/json": { schema: z.object({ ok: z.boolean() }) } },
        },
      },
    });
    expect(protectedRoute.security).toEqual(AUTH_SECURITY);

    const ctx = await createTestApp();
    cleanups.push(ctx.cleanup);

    const client = hc<typeof ctx.app>("http://localhost", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => ctx.app.request(input, init),
    });

    const res = await client.health.$get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
  });

  it("exempts /_storage/* from the 30s timeout and 1 MB bodyLimit while returning 404 under s3", async () => {
    const ctx = await createTestApp();
    cleanups.push(ctx.cleanup);

    const largePayload = new Uint8Array(1024 * 1024 + 512).fill(42);
    const putUrl = await ctx.container.storage.getSignedPutUrl("large/blob.bin", {
      contentType: "application/octet-stream",
      contentLength: largePayload.byteLength,
      expiresInSeconds: 60,
    });

    const putRes = await ctx.app.request(putUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: largePayload,
    });
    expect(putRes.status).toBe(200);

    const getUrl = await ctx.container.storage.getSignedGetUrl("large/blob.bin", {
      expiresInSeconds: 60,
    });
    const getRes = await ctx.app.request(getUrl, { method: "GET" });
    expect(getRes.status).toBe(200);
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(largePayload);

    const tamperedUrl = new URL(getUrl);
    tamperedUrl.searchParams.set("sig", "0".repeat(64));
    const tamperedRes = await ctx.app.request(tamperedUrl.toString(), {
      headers: { "X-Request-Id": "req-tampered" },
    });
    expect(tamperedRes.status).toBe(403);
    expect(await tamperedRes.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Invalid storage signature",
        requestId: "req-tampered",
      },
    });

    const s3Ctx = await createTestApp({
      STORAGE_DRIVER: "s3",
      S3_BUCKET: "test-bucket",
      S3_ENDPOINT: "http://localhost:9000",
      S3_FORCE_PATH_STYLE: "true",
    });
    cleanups.push(s3Ctx.cleanup);

    const s3Get = await s3Ctx.app.request("/_storage/object?key=abc", {
      headers: { "X-Request-Id": "req-s3-404" },
    });
    expect(s3Get.status).toBe(404);
    expect(await s3Get.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Not found",
        requestId: "req-s3-404",
      },
    });

    const s3Put = await s3Ctx.app.request("/_storage/object?key=abc", {
      method: "PUT",
      body: new Uint8Array([1, 2, 3]),
      headers: { "X-Request-Id": "req-s3-put-404" },
    });
    expect(s3Put.status).toBe(404);

    vi.useFakeTimers();
    const env = parseEnv({ NODE_ENV: "test" });
    const ac = new AbortController();
    const memStorage = createMemoryStorageAdapter({ signingSecret: env.STORAGE_SIGNING_SECRET });
    const slowApp = createApp({
      env,
      logger: createLogger(env),
      metrics: new NoopMetricsAdapter(),
      auth: {
        getSession: async () => null,
        hasPermission: async () => false,
        updateProfile: async () => {
          throw new Error("Not implemented");
        },
        pruneExpired: async () => ({ sessionsDeleted: 0, verificationsDeleted: 0 }),
        handler: async () => new Response("Not implemented", { status: 501 }),
      },
      cache: new MemoryCacheAdapter(),
      rateLimiter: new MemoryRateLimiterAdapter(),
      queue: new MemoryQueueAdapter({ logger: createLogger(env) }),
      pubsub: new MemoryPubSubAdapter(),
      taskRepository: stubTaskRepository,
      fileRepository: stubFileRepository,
      checkDb: async () => {},
      storage: {
        put: (k, b, o) => memStorage.put(k, b, o),
        get: (k, o) => memStorage.get(k, o),
        head: k => memStorage.head(k),
        delete: k => memStorage.delete(k),
        getSignedPutUrl: (k, o) => memStorage.getSignedPutUrl(k, o),
        getSignedGetUrl: (k, o) => memStorage.getSignedGetUrl(k, o),
        handleSignedRequest: () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(new Response("slow-ok", { status: 200 })), 35_000);
          }),
      },
      isShuttingDown: () => false,
      shutdownSignal: ac.signal,
    });
    cleanups.push(async () => {
      ac.abort();
    });

    const slowPromise = slowApp.request("/_storage/object?key=slow");
    await vi.advanceTimersByTimeAsync(35_000);
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe(200);
    expect(await slowRes.text()).toBe("slow-ok");
  });

  it("correlates requestId and traceparent into HTTP logs and skips SSE durations in createApp", async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString("utf8"));
        callback();
      },
    });
    const env = parseEnv({ NODE_ENV: "test", LOG_LEVEL: "info" });
    const logger = createLogger(env, sink);
    const metrics = new PromMetricsAdapter({ collectDefaultMetrics: false });
    const ac = new AbortController();
    cleanups.push(async () => {
      ac.abort();
    });

    const app = createApp({
      env,
      logger,
      metrics,
      auth: {
        getSession: async () => null,
        hasPermission: async () => false,
        updateProfile: async () => {
          throw new Error("Not implemented");
        },
        pruneExpired: async () => ({ sessionsDeleted: 0, verificationsDeleted: 0 }),
        handler: async () => new Response("event: ping\ndata: {}\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      },
      cache: new MemoryCacheAdapter(),
      rateLimiter: new MemoryRateLimiterAdapter(),
      queue: new MemoryQueueAdapter({ logger: createLogger(env) }),
      pubsub: new MemoryPubSubAdapter(),
      taskRepository: stubTaskRepository,
      fileRepository: stubFileRepository,
      checkDb: async () => {},
      storage: createMemoryStorageAdapter({ signingSecret: env.STORAGE_SIGNING_SECRET }),
      isShuttingDown: () => false,
      shutdownSignal: ac.signal,
    });

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const rootRes = await app.request("/", {
      headers: {
        "X-Request-Id": "req-app-trace",
        "traceparent": `00-${traceId}-00f067aa0ba902b7-01`,
      },
    });

    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("X-Request-Id")).toBe("req-app-trace");
    expect(rootRes.headers.get("traceparent")).toBeNull();

    const sseRes = await app.request("/api/auth/stream-stub", {
      headers: {
        traceparent: "bad-header",
      },
    });
    expect(sseRes.status).toBe(200);
    await sseRes.text();

    const entries = lines
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>);

    expect(entries).toHaveLength(2);
    expect(entries[0].reqId).toBe("req-app-trace");
    expect(entries[0].trace_id).toBe(traceId);
    expect(entries[0].span_id).toMatch(/^[0-9a-f]{16}$/);

    expect(entries[1].trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(entries[1].span_id).toMatch(/^[0-9a-f]{16}$/);

    const metricsRes = await app.request("/metrics");
    const metricsBody = await metricsRes.text();
    expect(metricsBody).toContain("http_requests_total{method=\"GET\",route=\"/api/auth/*\",status=\"200\"} 1");
    expect(metricsBody).not.toContain("http_request_duration_seconds_count{method=\"GET\",route=\"/api/auth/*\"");
  });

  it("keeps src/core and src/modules free of ioredis, bullmq, and hono-rate-limiter imports", () => {
    const rootDir = process.cwd();
    const checkedFiles = [
      ...collectTsFiles(path.join(rootDir, "src/core")),
      ...collectTsFiles(path.join(rootDir, "src/modules")),
    ];

    expect(checkedFiles.length).toBeGreaterThan(0);
    for (const filePath of checkedFiles) {
      const source = readFileSync(filePath, "utf8");
      expect(source).not.toMatch(/\bfrom\s+["'](?:ioredis|bullmq|hono-rate-limiter)/);
      expect(source).not.toMatch(/\bimport\s*\(\s*["'](?:ioredis|bullmq|hono-rate-limiter)/);
    }
  });

  it("wires Memory adapters when REDIS_URL is unset and Redis/BullMQ adapters when REDIS_URL is set", async () => {
    const memCtx = await createTestApp();
    cleanups.push(memCtx.cleanup);
    expect(memCtx.container.cache).toBeInstanceOf(MemoryCacheAdapter);
    expect(memCtx.container.rateLimiter).toBeInstanceOf(MemoryRateLimiterAdapter);
    expect(memCtx.container.queue).toBeInstanceOf(MemoryQueueAdapter);
    expect(memCtx.container.pubsub).toBeInstanceOf(MemoryPubSubAdapter);
    expect(memCtx.container.checkRedis).toBeUndefined();

    const redisCtx = await createTestApp({ REDIS_URL: "redis://127.0.0.1:6399" });
    cleanups.push(redisCtx.cleanup);
    expect(redisCtx.container.cache).toBeInstanceOf(RedisCacheAdapter);
    expect(redisCtx.container.rateLimiter).toBeInstanceOf(RedisRateLimiterAdapter);
    expect(redisCtx.container.queue).toBeInstanceOf(BullMQQueueAdapter);
    expect(redisCtx.container.pubsub).toBeInstanceOf(RedisPubSubAdapter);
    expect(typeof redisCtx.container.checkRedis).toBe("function");
  });

  it("exempts /api/v1/tasks/live from the 30s HTTP timeout()", async () => {
    vi.useFakeTimers();

    const env = parseEnv({ NODE_ENV: "test" });
    const ac = new AbortController();
    cleanups.push(async () => {
      ac.abort();
    });

    const memPubSub = new MemoryPubSubAdapter();
    const slowPubSub: typeof memPubSub = Object.assign(Object.create(memPubSub), {
      subscribe: async <T>(topic: string, listener: Parameters<typeof memPubSub.subscribe<T>>[1]) => {
        await new Promise(resolve => setTimeout(resolve, 35_000));
        return memPubSub.subscribe(topic, listener);
      },
    });

    const app = createApp({
      env,
      logger: createLogger(env),
      metrics: new NoopMetricsAdapter(),
      auth: {
        getSession: async () => ({
          user: {
            id: "u-live",
            name: "Live User",
            email: "live@example.com",
            emailVerified: true,
            image: null,
            role: "user",
            banned: false,
            banReason: null,
            banExpires: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          session: {
            id: "s-live",
            userId: "u-live",
            token: "tok-live",
            expiresAt: new Date(Date.now() + 60_000),
            ipAddress: null,
            userAgent: null,
            impersonatedBy: null,
          },
        }),
        hasPermission: async () => false,
        updateProfile: async () => {
          throw new Error("Not implemented");
        },
        pruneExpired: async () => ({ sessionsDeleted: 0, verificationsDeleted: 0 }),
        handler: async () => new Response("Not implemented", { status: 501 }),
      },
      cache: new MemoryCacheAdapter(),
      rateLimiter: new MemoryRateLimiterAdapter(),
      queue: new MemoryQueueAdapter({ logger: createLogger(env) }),
      pubsub: slowPubSub,
      taskRepository: stubTaskRepository,
      fileRepository: stubFileRepository,
      checkDb: async () => {},
      storage: createMemoryStorageAdapter({ signingSecret: env.STORAGE_SIGNING_SECRET }),
      isShuttingDown: () => false,
      shutdownSignal: ac.signal,
    });

    const resPromise = app.request("/api/v1/tasks/live");
    await vi.advanceTimersByTimeAsync(35_000);
    const res = await resPromise;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const sse = createSseReader(res, 5_000);
    cleanups.push(() => sse.close());
    const initEvt = await sse.next();
    expect(initEvt?.event).toBe("init");
  });

  it("enforces tiered rate limits, TRUST_PROXY IP resolution, user keying, and exemptions when RATE_LIMIT_ENABLED=true", async () => {
    const ctx = await createTestApp({
      RATE_LIMIT_ENABLED: true,
      TRUST_PROXY: false,
    });
    cleanups.push(ctx.cleanup);

    // Auth mutations (10 req/min): even with spoofed X-Forwarded-For when TRUST_PROXY=false, same bucket is exhausted
    for (let i = 0; i < 10; i++) {
      const res = await ctx.app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `203.0.113.${i + 1}`,
        },
        body: JSON.stringify({ email: "nobody@example.com", password: "WrongPassword123!" }),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("RateLimit-Policy")).toBe("10;w=60");
      expect(res.headers.get("RateLimit")).toContain(`remaining=${9 - i}`);
    }

    const blockedSignIn = await ctx.app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.200",
        "X-Request-Id": "req-auth-rl",
      },
      body: JSON.stringify({ email: "nobody@example.com", password: "WrongPassword123!" }),
    });
    expect(blockedSignIn.status).toBe(429);
    expect(Number(blockedSignIn.headers.get("Retry-After"))).toBeGreaterThanOrEqual(0);
    expect(await blockedSignIn.json()).toEqual({
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message: "Too many requests",
        requestId: "req-auth-rl",
      },
    });

    // Exempt routes never throttle or emit RateLimit headers
    const exemptPaths = [
      "/health",
      "/ready",
      "/metrics",
      "/doc",
      "/reference",
      "/api/auth/open-api/generate-schema",
    ];
    for (const exemptPath of exemptPaths) {
      for (let i = 0; i < 12; i++) {
        const res = await ctx.app.request(exemptPath);
        expect(res.status).toBe(200);
        expect(res.headers.get("RateLimit")).toBeNull();
      }
    }

    // Non-mutation /api/auth/* routes use 100 req/min general tier (not exhausted by auth_mutation)
    const sessionRes = await ctx.app.request("/api/auth/get-session");
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.headers.get("RateLimit-Policy")).toBe("100;w=60");
    expect(sessionRes.headers.get("RateLimit")).toContain("remaining=99");

    // Authenticated /api/v1/* routes key by user:${user.id} so distinct users from the same IP do not share quotas
    const userA = await ctx.seedUser({ email: "rla@example.com" });
    const userB = await ctx.seedUser({ email: "rlb@example.com" });

    for (let i = 0; i < 100; i++) {
      const res = await ctx.client.api.v1.me.$get(undefined, { headers: userA.headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("RateLimit-Policy")).toBe("100;w=60");
    }

    const userABlocked = await ctx.client.api.v1.me.$get(undefined, {
      headers: { ...userA.headers, "X-Request-Id": "req-user-a-429" },
    });
    expect(userABlocked.status).toBe(429);

    const userBAllowed = await ctx.client.api.v1.me.$get(undefined, { headers: userB.headers });
    expect(userBAllowed.status).toBe(200);
    expect(userBAllowed.headers.get("RateLimit")).toContain("remaining=99");

    // TRUST_PROXY=true respects X-Forwarded-For and X-Real-IP for unauthenticated auth mutations
    const proxiedCtx = await createTestApp({
      RATE_LIMIT_ENABLED: true,
      TRUST_PROXY: true,
    });
    cleanups.push(proxiedCtx.cleanup);

    for (let i = 0; i < 10; i++) {
      const res = await proxiedCtx.app.request("/api/auth/request-password-reset", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.10, 10.0.0.1",
        },
        body: JSON.stringify({ email: "a@example.com" }),
      });
      expect(res.status).not.toBe(429);
    }

    const proxiedBlocked = await proxiedCtx.app.request("/api/auth/request-password-reset", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-real-ip": "198.51.100.10",
      },
      body: JSON.stringify({ email: "a@example.com" }),
    });
    expect(proxiedBlocked.status).toBe(429);

    const differentClientIp = await proxiedCtx.app.request("/api/auth/request-password-reset", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.20",
      },
      body: JSON.stringify({ email: "a@example.com" }),
    });
    expect(differentClientIp.status).not.toBe(429);
  });

  it("exports reusable createUploadRateLimiter helper enforcing 10 req/min keyed by user or IP", async () => {
    const ctx = await createTestApp({ RATE_LIMIT_ENABLED: true });
    cleanups.push(ctx.cleanup);

    const user = await ctx.seedUser({ email: "uploader@example.com" });
    const uploadRouter = createRouter()
      .use("*", requestId())
      .onError(createErrorHandler())
      .post(
        "/api/v1/files",
        createUploadRateLimiter(ctx.container),
        c => c.json({ ok: true }, 201),
      );

    for (let i = 0; i < 10; i++) {
      const res = await uploadRouter.request("/api/v1/files", {
        method: "POST",
        headers: user.headers,
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("RateLimit-Policy")).toBe("10;w=60");
    }

    const blockedUpload = await uploadRouter.request("/api/v1/files", {
      method: "POST",
      headers: user.headers,
    });
    expect(blockedUpload.status).toBe(429);
  });

  it("exempts POST /api/v1/files and GET /api/v1/files/{id}/download from the 30s HTTP timeout()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

    const env = parseEnv({ NODE_ENV: "test" });
    const ac = new AbortController();
    cleanups.push(async () => {
      ac.abort();
    });

    const fileId = crypto.randomUUID();
    const userId = "u-files-timeout";
    const slowStorage = createMemoryStorageAdapter({ signingSecret: env.STORAGE_SIGNING_SECRET });
    const originalPut = slowStorage.put.bind(slowStorage);
    const originalGet = slowStorage.get.bind(slowStorage);
    let resolvePutEntered: (() => void) | undefined;
    const putEntered = new Promise<void>((resolve) => {
      resolvePutEntered = resolve;
    });
    let resolveGetEntered: (() => void) | undefined;
    const getEntered = new Promise<void>((resolve) => {
      resolveGetEntered = resolve;
    });
    const slowRecord = {
      id: fileId,
      userId,
      key: `files/${userId}/${fileId}`,
      originalName: "slow.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      checksumSha256: null,
      status: "ready" as const,
      expiresAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const app = createApp({
      env,
      logger: createLogger(env),
      metrics: new NoopMetricsAdapter(),
      auth: {
        getSession: async () => ({
          user: {
            id: userId,
            name: "Slow File User",
            email: "slow@example.com",
            emailVerified: true,
            image: null,
            role: "user",
            banned: false,
            banReason: null,
            banExpires: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          session: {
            id: "s-files-timeout",
            userId,
            token: "tok-files-timeout",
            expiresAt: new Date(Date.now() + 60_000),
            ipAddress: null,
            userAgent: null,
            impersonatedBy: null,
          },
        }),
        hasPermission: async () => true,
        updateProfile: async () => {
          throw new Error("Not implemented");
        },
        pruneExpired: async () => ({ sessionsDeleted: 0, verificationsDeleted: 0 }),
        handler: async () => new Response("Not implemented", { status: 501 }),
      },
      cache: new MemoryCacheAdapter(),
      rateLimiter: new MemoryRateLimiterAdapter(),
      queue: new MemoryQueueAdapter({ logger: createLogger(env) }),
      pubsub: new MemoryPubSubAdapter(),
      taskRepository: stubTaskRepository,
      fileRepository: {
        ...stubFileRepository,
        findById: async id => (id === fileId ? slowRecord : null),
        create: async input => ({
          ...slowRecord,
          ...input,
          id: input.id ?? crypto.randomUUID(),
          checksumSha256: input.checksumSha256 ?? null,
          expiresAt: input.expiresAt ?? null,
        }),
      },
      checkDb: async () => {},
      storage: {
        put: async (k, b, o) => {
          resolvePutEntered?.();
          await new Promise(resolve => setTimeout(resolve, 35_000));
          return originalPut(k, b, o);
        },
        get: async (k, o) => {
          resolveGetEntered?.();
          await new Promise(resolve => setTimeout(resolve, 35_000));
          return originalGet(k, o);
        },
        head: k => slowStorage.head(k),
        delete: k => slowStorage.delete(k),
        getSignedPutUrl: (k, o) => slowStorage.getSignedPutUrl(k, o),
        getSignedGetUrl: (k, o) => slowStorage.getSignedGetUrl(k, o),
      },
      isShuttingDown: () => false,
      shutdownSignal: ac.signal,
    });

    await originalPut(slowRecord.key, new TextEncoder().encode("slow"), { contentType: "text/plain" });

    const form = new FormData();
    form.set("file", new File(["slow"], "slow.txt", { type: "text/plain" }));
    const uploadPromise = app.request("/api/v1/files", {
      method: "POST",
      body: form,
    });
    await putEntered;
    await vi.advanceTimersByTimeAsync(35_000);
    const uploadRes = await uploadPromise;
    expect(uploadRes.status).toBe(201);

    const downloadPromise = app.request(`/api/v1/files/${fileId}/download`);
    await getEntered;
    await vi.advanceTimersByTimeAsync(35_000);
    const downloadRes = await downloadPromise;
    expect(downloadRes.status).toBe(200);
    expect(await downloadRes.text()).toBe("slow");
  });

  it("bypasses both 30s and 120s timeouts for streaming, storage, upload, and download routes", async () => {
    vi.useFakeTimers();

    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(EXTENDED_REQUEST_TIMEOUT_MS).toBe(120_000);
    expect(EXTENDED_TIMEOUT_PATH_PATTERNS).toEqual([]);
    expect(STREAMING_PATH_PATTERNS).toHaveLength(3);

    const router = createRouter()
      .use("*", requestId())
      .onError(createErrorHandler())
      .use("*", createRequestTimeoutMiddleware({
        // Even if an extended pattern overlaps, Tier 1 streaming/storage exemptions win.
        extendedPathPatterns: [/^\/api\/v1\//, /^\/_storage/],
      }))
      .all("*", async (c) => {
        await new Promise(resolve => setTimeout(resolve, 125_000));
        return c.json({ ok: true });
      });

    const exemptRequests: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/_storage" },
      { method: "PUT", path: "/_storage/objects/large.bin" },
      { method: "GET", path: "/api/v1/tasks/live" },
      { method: "GET", path: "/api/v1/tasks/live/" },
      { method: "POST", path: "/api/v1/files" },
      { method: "POST", path: "/api/v1/files/" },
      { method: "GET", path: "/api/v1/files/file-123/download" },
      { method: "GET", path: "/api/v1/files/file-123/download/" },
    ];

    const promises = exemptRequests.map(({ method, path }) =>
      router.request(path, { method }),
    );
    await vi.advanceTimersByTimeAsync(125_000);
    const responses = await Promise.all(promises);

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it("applies the 120s extended timeout to matched Tier 2 paths without timing out at 30s or 119s", async () => {
    vi.useFakeTimers();

    const router = createRouter()
      .use("*", requestId())
      .onError(createErrorHandler())
      .use("*", createRequestTimeoutMiddleware({
        extendedPathPatterns: [/^\/api\/v1\/reports(?:\/|$)/],
      }))
      .get("/api/v1/reports/completes", async (c) => {
        await new Promise(resolve => setTimeout(resolve, 119_000));
        return c.json({ status: "done" });
      })
      .get("/api/v1/reports/hangs", async (c) => {
        await new Promise(resolve => setTimeout(resolve, 125_000));
        return c.json({ status: "too-late" });
      });

    const completesPromise = router.request("/api/v1/reports/completes");
    const hangsPromise = router.request("/api/v1/reports/hangs", {
      headers: { "X-Request-Id": "req-ext-timeout" },
    });

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(89_000);
    const completedRes = await completesPromise;
    expect(completedRes.status).toBe(200);
    expect(await completedRes.json()).toEqual({ status: "done" });

    await vi.advanceTimersByTimeAsync(1_000);
    const timedOutRes = await hangsPromise;
    expect(timedOutRes.status).toBe(408);
    expect(await timedOutRes.json()).toEqual({
      error: {
        code: "REQUEST_TIMEOUT",
        message: "Extended request timeout",
        requestId: "req-ext-timeout",
      },
    });
  });

  it("keeps standard routes including GET /api/v1/files on the 30s default timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

    const env = parseEnv({ NODE_ENV: "test" });
    const ac = new AbortController();
    cleanups.push(async () => {
      ac.abort();
    });

    const router = createRouter()
      .use("*", requestId())
      .onError(createErrorHandler())
      .use("*", createRequestTimeoutMiddleware({
        extendedPathPatterns: [/^\/api\/v1\/reports(?:\/|$)/],
      }))
      .all("*", async (c) => {
        await new Promise(resolve => setTimeout(resolve, 35_000));
        return c.json({ ok: true });
      });

    const defaultRoutePromise = router.request("/api/v1/tasks", {
      headers: { "X-Request-Id": "req-default-timeout" },
    });
    const listFilesMiddlewarePromise = router.request("/api/v1/files", {
      method: "GET",
      headers: { "X-Request-Id": "req-files-list-mw-timeout" },
    });
    const storagePrefixMismatchPromise = router.request("/_storage-other", {
      headers: { "X-Request-Id": "req-storage-prefix-timeout" },
    });
    const postDownloadPromise = router.request("/api/v1/files/file-123/download", {
      method: "POST",
      headers: { "X-Request-Id": "req-files-download-post-timeout" },
    });

    await vi.advanceTimersByTimeAsync(30_000);

    const defaultRouteRes = await defaultRoutePromise;
    expect(defaultRouteRes.status).toBe(408);
    expect(await defaultRouteRes.json()).toEqual({
      error: {
        code: "REQUEST_TIMEOUT",
        message: "Request timeout",
        requestId: "req-default-timeout",
      },
    });

    const listFilesMiddlewareRes = await listFilesMiddlewarePromise;
    expect(listFilesMiddlewareRes.status).toBe(408);
    expect(await listFilesMiddlewareRes.json()).toEqual({
      error: {
        code: "REQUEST_TIMEOUT",
        message: "Request timeout",
        requestId: "req-files-list-mw-timeout",
      },
    });

    const storagePrefixMismatchRes = await storagePrefixMismatchPromise;
    expect(storagePrefixMismatchRes.status).toBe(408);
    expect(await storagePrefixMismatchRes.json()).toEqual({
      error: {
        code: "REQUEST_TIMEOUT",
        message: "Request timeout",
        requestId: "req-storage-prefix-timeout",
      },
    });

    const postDownloadRes = await postDownloadPromise;
    expect(postDownloadRes.status).toBe(408);
    expect(await postDownloadRes.json()).toEqual({
      error: {
        code: "REQUEST_TIMEOUT",
        message: "Request timeout",
        requestId: "req-files-download-post-timeout",
      },
    });

    const app = createApp({
      env,
      logger: createLogger(env),
      metrics: new NoopMetricsAdapter(),
      auth: {
        getSession: async () => ({
          user: {
            id: "u-files-list",
            name: "Files List User",
            email: "list@example.com",
            emailVerified: true,
            image: null,
            role: "user",
            banned: false,
            banReason: null,
            banExpires: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          session: {
            id: "s-files-list",
            userId: "u-files-list",
            token: "tok-files-list",
            expiresAt: new Date(Date.now() + 60_000),
            ipAddress: null,
            userAgent: null,
            impersonatedBy: null,
          },
        }),
        hasPermission: async () => true,
        updateProfile: async () => {
          throw new Error("Not implemented");
        },
        pruneExpired: async () => ({ sessionsDeleted: 0, verificationsDeleted: 0 }),
        handler: async () => new Response("Not implemented", { status: 501 }),
      },
      cache: new MemoryCacheAdapter(),
      rateLimiter: new MemoryRateLimiterAdapter(),
      queue: new MemoryQueueAdapter({ logger: createLogger(env) }),
      pubsub: new MemoryPubSubAdapter(),
      taskRepository: stubTaskRepository,
      fileRepository: {
        ...stubFileRepository,
        list: () => new Promise(() => {}),
      },
      checkDb: async () => {},
      storage: createMemoryStorageAdapter({ signingSecret: env.STORAGE_SIGNING_SECRET }),
      isShuttingDown: () => false,
      shutdownSignal: ac.signal,
    });

    const listResPromise = app.request("/api/v1/files", {
      headers: { "X-Request-Id": "req-app-files-list-timeout" },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const listRes = await listResPromise;
    expect(listRes.status).toBe(408);
    expect(await listRes.json()).toEqual({
      error: {
        code: "REQUEST_TIMEOUT",
        message: "Request timeout",
        requestId: "req-app-files-list-timeout",
      },
    });
  });
});
