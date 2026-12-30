import type { MiddlewareHandler } from "hono";
import type { AppBindings, PlatformDeps } from "@/core/types";
import type { FileRepository } from "@/modules/files/files.repository";
import type { TaskRepository } from "@/modules/tasks/tasks.repository";
import { $ } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { timeout } from "hono/timeout";

import { createErrorHandler, getRequestId, notFoundHandler, PayloadTooLargeError } from "@/core/errors";
import { createRouter } from "@/core/http";
import { createHttpLogger } from "@/core/logger";
import { metricsMiddleware } from "@/core/observability/metrics";
import { traceContext } from "@/core/observability/trace";
import { createOpenAPIDocumentConfig, registerOpenAPISecuritySchemes } from "@/core/openapi";
import { createApiRateLimiter, createAuthRateLimiter } from "@/core/rate-limit";
import { createSseConnectionTracker } from "@/core/realtime/sse";
import { createAuthModule } from "@/modules/auth/auth.index";
import { createFilesModule } from "@/modules/files/files.index";
import { createSystemModule } from "@/modules/system/system.index";
import { createTasksModule } from "@/modules/tasks/tasks.index";

const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;
const UPLOAD_BODY_LIMIT_OVERHEAD_BYTES = 64 * 1024;

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const EXTENDED_REQUEST_TIMEOUT_MS = 120_000;

const SIGNED_STORAGE_PATH_PATTERN = /^\/_storage(?:\/|$)/;
const FILE_DOWNLOAD_PATH_PATTERN = /^\/api\/v1\/files\/[^/]+\/download\/?$/;

/**
 * Tier 1 (exempt): long-lived streaming, signed storage, and file download paths
 * that bypass request timeouts altogether. File downloads (`GET /api/v1/files/:id/download`)
 * and multipart uploads (`POST /api/v1/files`) are method-scoped so non-`GET` downloads
 * and `GET /api/v1/files` stay on Tier 3.
 */
export const STREAMING_PATH_PATTERNS: readonly RegExp[] = [
  SIGNED_STORAGE_PATH_PATTERN,
  /^\/api\/v1\/tasks\/live\/?$/,
  FILE_DOWNLOAD_PATH_PATTERN,
];

/**
 * Tier 2 (extended): extension point for non-streaming routes that legitimately
 * need more than {@link DEFAULT_REQUEST_TIMEOUT_MS} (e.g., reports, batch jobs,
 * or LLM operations). Matched paths receive {@link EXTENDED_REQUEST_TIMEOUT_MS}
 * instead of being exempted from timeouts entirely.
 */
export const EXTENDED_TIMEOUT_PATH_PATTERNS: readonly RegExp[] = [];

export interface RequestTimeoutMiddlewareOptions {
  streamingPathPatterns?: readonly RegExp[];
  extendedPathPatterns?: readonly RegExp[];
  defaultTimeoutMs?: number;
  extendedTimeoutMs?: number;
}

function isSignedStoragePath(path: string): boolean {
  return SIGNED_STORAGE_PATH_PATTERN.test(path);
}

function isMultipartUploadRequest(method: string, path: string): boolean {
  return method.toUpperCase() === "POST"
    && (path === "/api/v1/files" || path === "/api/v1/files/");
}

function isUploadRateLimitedRequest(method: string, path: string): boolean {
  if (method.toUpperCase() !== "POST") {
    return false;
  }
  return (
    path === "/api/v1/files"
    || path === "/api/v1/files/"
    || path === "/api/v1/files/presign"
    || path === "/api/v1/files/presign/"
  );
}

export function createRequestTimeoutMiddleware(
  options: RequestTimeoutMiddlewareOptions = {},
): MiddlewareHandler<AppBindings> {
  const streamingPathPatterns = options.streamingPathPatterns ?? STREAMING_PATH_PATTERNS;
  const extendedPathPatterns = options.extendedPathPatterns ?? EXTENDED_TIMEOUT_PATH_PATTERNS;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const extendedTimeoutMs = options.extendedTimeoutMs ?? EXTENDED_REQUEST_TIMEOUT_MS;

  const extendedTimeout = timeout(
    extendedTimeoutMs,
    () => new HTTPException(408, { message: "Extended request timeout" }),
  );
  const defaultTimeout = timeout(
    defaultTimeoutMs,
    () => new HTTPException(408, { message: "Request timeout" }),
  );

  return async (c, next) => {
    const { method, path } = c.req;
    const isExemptPattern = streamingPathPatterns.some(pattern =>
      pattern.test(path)
      && (pattern !== FILE_DOWNLOAD_PATH_PATTERN || method.toUpperCase() === "GET"),
    );
    if (isMultipartUploadRequest(method, path) || isExemptPattern) {
      return next();
    }
    if (extendedPathPatterns.some(pattern => pattern.test(path))) {
      return extendedTimeout(c, next);
    }
    return defaultTimeout(c, next);
  };
}

const defaultBodyLimit = bodyLimit({
  maxSize: DEFAULT_BODY_LIMIT_BYTES,
  onError: () => {
    throw new PayloadTooLargeError("Request body exceeds 1 MB limit");
  },
});

const defaultSecureHeaders = secureHeaders();
const referenceSecureHeaders = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
    styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://fonts.googleapis.com"],
    fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
    imgSrc: ["'self'", "data:", "https:"],
    connectSrc: ["'self'"],
  },
});

export function createApp(deps: PlatformDeps & {
  taskRepository: TaskRepository;
  fileRepository: FileRepository;
}) {
  const uploadBodyLimit = bodyLimit({
    maxSize: deps.env.STORAGE_MAX_FILE_SIZE_BYTES + UPLOAD_BODY_LIMIT_OVERHEAD_BYTES,
    onError: () => {
      throw new PayloadTooLargeError("File upload exceeds maximum allowed body size");
    },
  });

  const base = $(
    createRouter()
      .use("*", requestId())
      .use("*", traceContext())
      .use("*", createHttpLogger(deps.logger))
      .use("*", metricsMiddleware(deps.metrics))
      .use("*", cors({ origin: deps.env.CORS_ORIGINS, credentials: true }))
      .use("*", async (c, next) => {
        if (c.req.path === "/reference") {
          return referenceSecureHeaders(c, next);
        }
        return defaultSecureHeaders(c, next);
      })
      .use("*", async (c, next) => {
        if (isSignedStoragePath(c.req.path)) {
          return next();
        }
        if (isMultipartUploadRequest(c.req.method, c.req.path)) {
          return uploadBodyLimit(c, next);
        }
        return defaultBodyLimit(c, next);
      })
      .use("*", createRequestTimeoutMiddleware()),
  )
    .notFound(notFoundHandler)
    .onError(createErrorHandler(deps.logger));

  registerOpenAPISecuritySchemes(base);

  const withDocsAndAuth = $(
    base
      .doc31("/doc", () => createOpenAPIDocumentConfig(deps.env.APP_NAME))
      .get(
        "/reference",
        Scalar({
          pageTitle: deps.env.APP_NAME,
          theme: "kepler",
          layout: "classic",
          sources: [
            { url: "/doc", title: "API" },
            ...(deps.env.NODE_ENV !== "production"
              ? [{ url: "/api/auth/open-api/generate-schema", title: "Auth" }]
              : []),
          ],
        }),
      )
      .use("/api/auth/*", createAuthRateLimiter(deps))
      .on(["POST", "GET"], "/api/auth/*", c => deps.auth.handler(c.req.raw))
      .on(["PUT", "GET"], "/_storage/*", async (c) => {
        if (!deps.storage.handleSignedRequest) {
          return c.json({
            error: {
              code: "NOT_FOUND",
              message: "Not found",
              requestId: getRequestId(c),
            },
          }, 404);
        }
        return deps.storage.handleSignedRequest(c.req.raw, {
          requestId: getRequestId(c),
        });
      }),
  );

  const sseConnections = createSseConnectionTracker(deps.env.MAX_SSE_CONNECTIONS);

  const apiV1 = $(
    createRouter()
      .use("*", createApiRateLimiter(deps, {
        skip: c => isUploadRateLimitedRequest(c.req.method, c.req.path),
      })),
  )
    .route("/", createAuthModule(deps))
    .route("/", createTasksModule({ ...deps, sseConnections }))
    .route("/", createFilesModule(deps));

  return withDocsAndAuth
    .route("/", createSystemModule(deps))
    .route("/api/v1", apiV1);
}

export type AppType = ReturnType<typeof createApp>;
