// Host header checks for listeners that serve unpublished material on loopback
// without credentials: the single-site preview origin (no token) and the local
// development server. Binding to 127.0.0.1 keeps other machines out, but not a
// web page whose own name re-resolves to 127.0.0.1 (DNS rebinding): the
// browser then sends that page's name as Host. Only loopback names are
// accepted.

/** True for 127.0.0.1, localhost, [::1] and *.localhost, with or without a port. */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (typeof hostHeader !== 'string') return false;
  let host = hostHeader.trim().toLowerCase();
  if (host === '') return false;
  if (host.startsWith('[')) return /^\[::1\](:\d+)?$/.test(host);
  const match = /^([^:]+)(:\d+)?$/.exec(host);
  if (!match) return false;
  const name = match[1] ?? '';
  host = name.endsWith('.') ? name.slice(0, -1) : name;
  return host === '127.0.0.1' || host === 'localhost' || host.endsWith('.localhost');
}

export const MISDIRECTED_TEXT = 'This listener answers only loopback host names (127.0.0.1, localhost, *.localhost).\n';
