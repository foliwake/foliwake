// The address a link out to a site opens, written beside it: the reader sees which host and port the server
// resolved, and can copy it when the link does not open.

/** The address as a reader checks it: host, port and path, without the scheme or a lone trailing slash. */
export function addressText(href: string): string {
  try {
    const url = new URL(href);
    const path = url.pathname === '/' ? '' : url.pathname;
    return `${url.host}${path}`;
  } catch {
    return href;
  }
}

/** The address of a link, as small monospace text; `kind` names it for tests (`<kind>-address`). */
export function SiteAddress({ href, kind }: { href: string; kind: string }) {
  return (
    <span className="text-muted-foreground font-mono text-xs break-all" data-testid={`${kind}-address`}>
      {addressText(href)}
    </span>
  );
}
