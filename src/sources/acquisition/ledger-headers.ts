// Rate-limit response headers (ledger.ts): Retry-After and the rate windows a response reports.
export type HeaderBag = Headers | Record<string, string | string[] | undefined>;

export function header(headers: HeaderBag, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (value === undefined) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

/** Retry-After in ms from now (delta-seconds or an HTTP date), or null. */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^\d{1,10}$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  if (!/[a-z]/i.test(text) || !Number.isFinite(date)) return null;
  return Math.max(0, date - now);
}

const intHeader = (headers: HeaderBag, name: string): number | null => {
  const v = header(headers, name);
  return v !== null && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : null;
};

/** Rate windows a response reports (GitHub x-ratelimit-*, GitLab RateLimit-*). */
export function windowsOf(
  headers: HeaderBag,
): Array<{ resource: string; limit: number; remaining: number; resetMs: number | null }> {
  const out: Array<{ resource: string; limit: number; remaining: number; resetMs: number | null }> = [];
  const gh = {
    limit: intHeader(headers, 'x-ratelimit-limit'),
    remaining: intHeader(headers, 'x-ratelimit-remaining'),
    reset: intHeader(headers, 'x-ratelimit-reset'),
  };
  if (gh.limit !== null && gh.remaining !== null)
    out.push({
      resource: (header(headers, 'x-ratelimit-resource') ?? 'core').trim().slice(0, 64) || 'core',
      limit: gh.limit,
      remaining: gh.remaining,
      resetMs: gh.reset === null ? null : gh.reset * 1000,
    });
  const gl = {
    limit: intHeader(headers, 'ratelimit-limit'),
    remaining: intHeader(headers, 'ratelimit-remaining'),
    reset: intHeader(headers, 'ratelimit-reset'),
  };
  if (gl.limit !== null && gl.remaining !== null)
    out.push({
      resource: 'api',
      limit: gl.limit,
      remaining: gl.remaining,
      resetMs: gl.reset === null ? null : gl.reset * 1000,
    });
  return out;
}
