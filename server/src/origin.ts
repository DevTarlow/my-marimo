const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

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
