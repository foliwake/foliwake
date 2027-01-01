// The action row of the page drawer (PageDrawer.tsx): «Update this page» (preview-page.ts), set apart
// from the links that only open something: the preview and live links (for a shared part, a page that
// shows it) and the original source when its provider supports a link. Last, for a live page, «Take off
// live…» (live-changes.tsx), or why it is not offered.
import type { PluginRegistryView, ReleasePage, SourceLink } from '../../api/types';
import { pluginName } from '../shared';
import { TAKE_OFFLINE } from '../live-change/texts';
import type { UnpublishOffer } from './live-changes';
import { reviewLinkText } from './row-texts';

import { ICON } from '@/components/icons';
import { Button, buttonVariants } from '@/components/ui/button';

const PROVIDERS: Record<string, string> = {
  'google-docs': 'Google Docs',
  'git-markdown': 'Git',
  github: 'GitHub',
  gitlab: 'GitLab',
  drupal: 'Drupal',
};

/** Only http(s) links without credentials are ever rendered (defence in depth; the server validates them). */
function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** A link that opens in a new tab, styled as an outline button. */
function OutLink({ href, test, children }: { href: string; test: string; children: string }) {
  return (
    <a className={buttonVariants({ variant: 'outline' })} href={href} target="_blank" rel="noopener noreferrer" data-link={test}>
      {children}
      <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
    </a>
  );
}

export function DrawerActions({
  page,
  link,
  plugins,
  onPreviewPage,
  disabled,
  unpublish = null,
}: {
  page: ReleasePage;
  /** The page's link in its source (null: not loaded or not available). */
  link: SourceLink | null;
  plugins: PluginRegistryView;
  /** «Update this page»: sync this page from its source, then preview it alone. */
  onPreviewPage?: (() => void) | undefined;
  /** A preview or publication is running. */
  disabled: boolean;
  /** Taking the page off live (null: it is not live). */
  unpublish?: UnpublishOffer | null;
}) {
  const sourceUrl = link ? safeUrl(link.url) : null;
  const provider = link?.provider ? (PROVIDERS[link.provider] ?? pluginName(plugins, link.provider)) : null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {onPreviewPage && page.source ? (
        <Button type="button" variant="outline" className="sm:mr-2" disabled={disabled} onClick={onPreviewPage} data-action="drawer-preview-page">
          <ICON.take aria-hidden="true" />
          Update this page
        </Button>
      ) : null}
      <div className="flex flex-wrap gap-2 empty:hidden sm:border-l sm:pl-4" role="group" aria-label="Open">
        {page.links.preview ? <OutLink href={page.links.preview} test="drawer-preview">{reviewLinkText(page, 'preview')}</OutLink> : null}
        {page.links.live ? <OutLink href={page.links.live} test="drawer-live">{reviewLinkText(page, 'live')}</OutLink> : null}
        {sourceUrl && provider ? <OutLink href={sourceUrl} test="source">{`Open in ${provider}`}</OutLink> : null}
      </div>
      {unpublish ? <TakeOffLive offer={unpublish} /> : null}
    </div>
  );
}

/** «Take off live…»: confirmed first (UnpublishDialog.tsx); disabled with the reason when not offered. */
function TakeOffLive({ offer }: { offer: UnpublishOffer }) {
  const { reason } = offer;
  return (
    <div className="flex flex-wrap items-center gap-2 sm:ml-auto" data-testid="take-off-live">
      <Button type="button" variant="outline" className="text-destructive" disabled={reason !== null} onClick={offer.onOpen} data-action="drawer-unpublish">
        <ICON.danger aria-hidden="true" />
        {offer.isLast ? `${TAKE_OFFLINE}…` : 'Take off live…'}
      </Button>
      {reason ? (
        <span className="text-muted-foreground text-xs" data-testid="take-off-live-reason">
          {reason}
        </span>
      ) : null}
    </div>
  );
}
