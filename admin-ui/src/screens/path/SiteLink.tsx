// A link out to a site («Open preview», «Open live») with the address it opens written beside it: the
// reader sees which host and port the server resolved, and can copy it when the link does not open.
import { useId } from 'react';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';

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

/** An outline button that opens `href` in a new tab, with its address under it. */
export function SiteLinkButton({ href, label, kind }: { href: string; label: string; kind: string }) {
  return (
    <>
      <Button asChild variant="outline" className="w-full md:w-fit">
        <a href={href} target="_blank" rel="noopener noreferrer" data-link={kind}>
          {label}
          <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
        </a>
      </Button>
      <SiteAddress href={href} kind={kind} />
    </>
  );
}

/** Why «Open live» has nothing to open (null: it has). */
function nothingLive(livePages: number | null): string | null {
  if (livePages === null) return 'Nothing is published yet.';
  if (livePages === 0) return 'No pages are live yet: publish them on Pages.';
  return null;
}

/** «Open live», or the same button disabled with its reason while no page is live. */
export function OpenLiveButton({ base, livePages }: { base: string | null; livePages: number | null }) {
  const reasonId = useId();
  if (!base) return null;
  const reason = nothingLive(livePages);
  if (!reason) return <SiteLinkButton href={`${base}/`} label="Open live" kind="site-live" />;
  return (
    <>
      <Button variant="outline" className="w-full md:w-fit" disabled aria-describedby={reasonId} data-link="site-live">
        Open live
        <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
      </Button>
      <span id={reasonId} className="text-muted-foreground text-xs" data-testid="site-live-reason">
        {reason}
      </span>
    </>
  );
}
