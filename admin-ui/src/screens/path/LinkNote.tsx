// How the preview and live addresses are protected, and why a link is missing («no public address:
// set it in Addresses & access»). Pages shows it above its list, Overview under the path strip.
import type { ReactNode } from 'react';

import type { ReleaseLinks } from '../../api/types';
import { siteHash } from '../../routes';

import { linkClass } from '@/lib/classes';

const LOCAL_NO_PASSWORD = 'Local preview, no password.';
const LOCAL_PASSWORD =
  'Local preview · Preview password configured: the browser asks for it (user name “preview”).';
const PUBLIC_NOT_VERIFIED = [
  'Protection of the public preview is not verified by Foliwake.',
  'Access may be controlled by the CDN or your sign-in system.',
].join(' ');

export function LinkNote({ links, siteId }: { links: ReleaseLinks; siteId: string }) {
  const parts: ReactNode[] = [];
  if (links.mode === 'local-no-password') parts.push(<span key="m">{LOCAL_NO_PASSWORD}</span>);
  else if (links.mode === 'local-password-configured') parts.push(<span key="m">{LOCAL_PASSWORD}</span>);
  else if (links.mode === 'public-not-verified') {
    parts.push(<span key="m">{PUBLIC_NOT_VERIFIED}</span>);
    if (links.previewPasswordConfigured) parts.push(<span key="p"> Preview password configured.</span>);
  }
  const missing = [links.preview.missing, links.live.missing].filter((m): m is string => Boolean(m));
  return (
    <p className="text-muted-foreground text-xs" data-testid="link-note" data-mode={links.mode}>
      {parts}
      {missing.map((m) => {
        const [before, after] = m.split('Addresses & access');
        return (
          <span key={m} data-testid="link-missing">
            {' '}
            {before}
            {after !== undefined ? (
              <>
                <a className={linkClass} href={siteHash(siteId, 'settings', 'addresses')}>
                  Addresses &amp; access
                </a>
                {after}
              </>
            ) : null}
          </span>
        );
      })}
    </p>
  );
}
