// What a reader has to know before opening the preview: that it asks for a password, that this server cannot tell
// whether its address is protected, or why there is no link («no public address: set it in Addresses & access»).
// Nothing for whoever gets in without a password.
import type { ReactNode } from 'react';

import type { ReleaseLinks } from '../../api/types';
import { siteHash } from '../../routes';

import { linkClass } from '@/lib/classes';

const ASKS_PASSWORD = 'The preview asks for its password (user name “preview”).';
const PUBLIC_NOT_VERIFIED = [
  'Protection of the public preview is not verified by Foliwake.',
  'Access may be controlled by the CDN or your sign-in system.',
].join(' ');

export function LinkNote({ links, siteId }: { links: ReleaseLinks; siteId: string }) {
  const parts: ReactNode[] = [];
  if (links.mode === 'local-password-configured') parts.push(<span key="m">{ASKS_PASSWORD}</span>);
  else if (links.mode === 'public-not-verified') {
    parts.push(<span key="m">{PUBLIC_NOT_VERIFIED}</span>);
    if (links.previewPasswordConfigured) parts.push(<span key="p"> Preview password configured.</span>);
  }
  const missing = [links.preview.missing, links.live.missing].filter((m): m is string => Boolean(m));
  if (parts.length === 0 && missing.length === 0) return null;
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
