const DEFAULT_TIME_ZONE = "UTC";

function resolveCanonicalTimeZone(timeZone: string): string | null {
  try {
    return new Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions().timeZone;
  }
  catch {
    return null;
  }
}

export function normalizeTimeZone(
  input: string | null | undefined,
  fallback = DEFAULT_TIME_ZONE,
): string {
  const candidate = input?.trim();
  if (candidate) {
    const resolved = resolveCanonicalTimeZone(candidate);
    if (resolved) {
      return resolved;
    }
  }

  const trimmedFallback = fallback.trim();
  if (trimmedFallback) {
    const resolvedFallback = resolveCanonicalTimeZone(trimmedFallback);
    if (resolvedFallback) {
      return resolvedFallback;
    }
  }

  return DEFAULT_TIME_ZONE;
}
