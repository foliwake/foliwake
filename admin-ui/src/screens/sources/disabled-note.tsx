// The line «Update preview» and «Take into preview» show when a site has paused sources (`enabled: false`): they
// are not fetched, and their pages stay as they are (preview from the kept copy, live until unpublished).
import type { SourceView } from '../../api/types';
import { siteHash } from '../../routes';

import { linkClass } from '@/lib/classes';

/** The paused sources of a site, by name; nothing when there are none. */
export function DisabledSourcesNote({
  siteId,
  sources,
}: {
  siteId: string;
  sources: readonly Pick<SourceView, 'id' | 'displayName' | 'enabled'>[];
}) {
  const disabled = sources.filter((s) => !s.enabled);
  if (disabled.length === 0) return null;
  return (
    <p className="text-muted-foreground text-xs" data-testid="disabled-sources-note">
      Skipped (paused):{' '}
      {disabled.map((s, i) => (
        <span key={s.id}>
          {i > 0 ? ', ' : ''}
          <a className={linkClass} href={siteHash(siteId, 'sources', s.id)}>
            {s.displayName}
          </a>
        </span>
      ))}
      . {disabled.length === 1 ? 'Its pages stay' : 'Their pages stay'} as they are in the preview and on live.
    </p>
  );
}
