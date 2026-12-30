import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time string comparison that hashes both UTF-8 inputs with SHA-256
 * before calling `timingSafeEqual`, preventing both timing and length-leak oracles.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}
