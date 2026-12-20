import { BadRequestError, ConflictError, ValidationError } from "@/core/errors";

interface DbErrorShape {
  code?: unknown;
  cause?: unknown;
}

function extractCodes(err: unknown): Set<string> {
  const codes = new Set<string>();
  const seen = new Set<unknown>();
  let current: unknown = err;

  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const obj = current as DbErrorShape;
    if (typeof obj.code === "string") {
      codes.add(obj.code);
    }
    current = obj.cause;
  }

  return codes;
}

export function normalizeDbError(err: unknown): unknown {
  const codes = extractCodes(err);

  if (codes.has("23505")) {
    return new ConflictError("Resource already exists", { cause: err });
  }

  if (codes.has("23503")) {
    return new BadRequestError("Referenced resource does not exist", {
      code: "FOREIGN_KEY_VIOLATION",
      cause: err,
    });
  }

  if (codes.has("23502") || codes.has("23514")) {
    return new ValidationError("Database constraint validation failed", { cause: err });
  }

  return err;
}
