const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function parseAllowedOriginsEnv(raw?: string): Set<string> {
  const result = new Set<string>();
  if (!raw) return result;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        result.add(`${url.protocol}//${url.host}`);
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return result;
}

export function isAllowedOrigin(
  origin: string,
  extraAllowedOrigins: ReadonlySet<string> = new Set()
): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }

  if (LOCAL_HOSTNAMES.has(url.hostname)) {
    return true;
  }

  const normalized = `${url.protocol}//${url.host}`;
  return extraAllowedOrigins.has(normalized);
}
