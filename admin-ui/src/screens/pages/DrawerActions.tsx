// The action row of the page drawer (PageDrawer.tsx): «Preview this page» (preview-page.ts), the
// preview and live links, and the original source when its provider supports a link.
import type { PluginRegistryView, ReleasePage, SourceLink } from '../../api/types';
import { pluginName } from '../shared';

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
}: {
  page: ReleasePage;
  /** The page's link in its source (null: not loaded or not available). */
  link: SourceLink | null;
  plugins: PluginRegistryView;
  /** «Preview this page»: sync this page from its source, then preview it alone. */
  onPreviewPage?: (() => void) | undefined;
  /** A preview or publication is running. */
  disabled: boolean;
}) {
  const sourceUrl = link ? safeUrl(link.url) : null;
  const provider = link?.provider ? (PROVIDERS[link.provider] ?? pluginName(plugins, link.provider)) : null;
  return (
    <div className="flex flex-wrap gap-2">
      {onPreviewPage && page.source ? (
        <Button type="button" variant="outline" disabled={disabled} onClick={onPreviewPage} data-action="drawer-preview-page">
          Preview this page
        </Button>
      ) : null}
      {page.links.preview ? <OutLink href={page.links.preview} test="drawer-preview">Open preview</OutLink> : null}
      {page.links.live ? <OutLink href={page.links.live} test="drawer-live">Open live</OutLink> : null}
      {sourceUrl && provider ? <OutLink href={sourceUrl} test="source">{`Open in ${provider}`}</OutLink> : null}
    </div>
  );
}
