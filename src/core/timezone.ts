const DEFAULT_TIME_ZONE = "UTC";

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions();
    return true;
  }
  catch {
    return false;
  }
}

export function normalizeTimeZone(
  input: string | null | undefined,
  fallback = DEFAULT_TIME_ZONE,
): string {
  const candidate = input?.trim();
  if (candidate && isValidTimeZone(candidate)) {
    return candidate;
  }

  const trimmedFallback = fallback.trim();
  if (trimmedFallback && isValidTimeZone(trimmedFallback)) {
    return trimmedFallback;
  }

  return DEFAULT_TIME_ZONE;
}
