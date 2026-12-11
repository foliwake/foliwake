// The options of OperationContext.fetch (operation.ts): what a plugin may ask of an approved
// request. Everything else about a request (hosts, redirects, budgets) is the engine's rule.

export interface FetchInit {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  /** POST only; at most 64 KiB. */
  body?: string | Uint8Array;
  /**
   * The kind of request for the opt-in timings (`^[a-z][a-z0-9-]{0,31}$`, e.g. 'drive-list'): the
   * engine also counts it as `http.requests.<metric>`. Anything else is refused.
   */
  metric?: string;
  /**
   * 'follow' (default): redirects are followed under the rules of `fetch` (same host, at most 5, never
   * https → http). 'manual': a 3xx response is returned as it is (with its Location header), so the plugin can
   * check a redirect to another host itself and request it with a new, separately checked `fetch`.
   */
  redirect?: 'follow' | 'manual';
}
