/** Redact a download capability in logs only; routing/authentication keep the original URL. */
export function requestLogURL(value: string) {
  const queryStart = value.indexOf('?');
  if (queryStart < 0) return value;
  const rawPath = value.slice(0, queryStart);
  let path = rawPath;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    /* Invalid paths still use the raw scoped pattern. */
  }
  if (!/^\/v1\/messages\/[^/]+\/file\/?$/.test(path)) return value;
  const query = value
    .slice(queryStart + 1)
    .split('&')
    .map((part) => {
      const equals = part.indexOf('='),
        key = equals < 0 ? part : part.slice(0, equals);
      try {
        if (decodeURIComponent(key.replace(/\+/g, ' ')) === 'download') return key + '=[REDACTED]';
      } catch {
        /* Leave unrelated malformed keys untouched. */
      }
      return part;
    })
    .join('&');
  return rawPath + '?' + query;
}

interface LogRequest {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string; remotePort?: number };
  raw?: { socket?: { remoteAddress?: string; remotePort?: number } };
}

/** Same useful fields as Fastify's serializer, with a scoped capability-safe URL. */
export function apiRequestLogSerializer(request: LogRequest) {
  const socket = request.socket ?? request.raw?.socket;
  const version = request.headers?.['accept-version'];
  return {
    method: request.method,
    url: requestLogURL(request.url ?? ''),
    version: typeof version === 'string' ? version : undefined,
    host: request.host,
    remoteAddress: request.ip ?? socket?.remoteAddress,
    remotePort: socket?.remotePort,
  };
}
