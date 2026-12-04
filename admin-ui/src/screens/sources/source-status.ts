// Status texts of a content source on Sources: the compact status, the page count of the preview and a
// diagnostic without its machine code. Pure (no React): test/admin-ui/source-status.test.js runs it in node.
import type { ReleaseView, SourceView } from '../../api/types';
import { whenPrepared } from '../when';

export type View = Extract<ReleaseView, { available: true }>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Pages of this source in the current preview (live-only pages and pages available remotely are not counted). */
export function pageCount(view: View, sourceId: string): string {
  return `${plural(view.pages.filter((p) => p.source === sourceId && p.state !== 'live-only').length, 'page')} in the current preview`;
}

/**
 * A diagnostic without its machine code (`CODE: message`, `(CODE)`) and the plugin call it came from
 * (`plugin "git-markdown" scan: CODE: …`): the code stays in the details.
 */
export function plainReason(text: string): string {
  return text
    .replace(/^plugin "[^"]+" [A-Za-z]+(?: failed)?:\s*/, '')
    .replace(/^[A-Z][A-Z0-9_]{3,}:\s*/, '')
    .replace(/\s*\([A-Z][A-Z0-9_]{3,}\)/g, '')
    .trim();
}

/**
 * The approved compact status: ONE badge for the most useful evidenced state, then the connection
 * check and the content update with their times. Unknown or stale evidence says so; a passed check
 * is never shown as fetched content. The four separate facts are in the details.
 */
export function statusParts(
  source: SourceView,
  view: View | null,
): { badge: { kind: 'good' | 'warning' | 'neutral' | 'info'; text: string }; connection: string; content: string } {
  const { check, sync, config } = source.states;
  const stale = check !== 'never' && config.revision !== null && check.configRevision !== config.revision;
  const input = view?.preview?.inputs?.[source.id] ?? null;
  const failed = sync !== 'never' && 'failed' in sync ? sync : null;
  const badge: { kind: 'good' | 'warning' | 'neutral' | 'info'; text: string } =
    source.states.plugin === 'disabled'
      ? { kind: 'neutral', text: 'Disabled by configuration' }
      : source.states.plugin !== 'installed'
        ? { kind: 'warning', text: 'Plugin unavailable' }
        : !source.enabled
          ? { kind: 'neutral', text: 'Paused' }
          : failed
            ? { kind: 'warning', text: 'Update failed' }
            : source.mode === 'working-folder'
              ? view?.preview
                ? { kind: 'good', text: 'In the preview' }
                : { kind: 'neutral', text: 'No preview yet' }
              : sync === 'never'
                ? { kind: 'neutral', text: 'Not fetched yet' }
                : input
                  ? { kind: 'good', text: 'Content available' }
                  : view?.preview && view.preview.inputs === null
                    ? { kind: 'neutral', text: 'Preview inputs not recorded' }
                    : { kind: 'info', text: 'Fetched, not in the preview' };
  const connection =
    check === 'never'
      ? 'Not checked'
      : check.ok
        ? `Passed ${whenPrepared(check.at)}${stale ? ' · settings changed since' : ''}`
        : check.code === 'SOURCE_UNSUPPORTED'
          ? 'Not supported on this server'
          : `Failed ${whenPrepared(check.at)}${stale ? ' · settings changed since' : ''}`;
  const content =
    source.mode === 'working-folder'
      ? view?.preview
        ? `Read ${whenPrepared(view.preview.at)}`
        : 'Read when the preview is prepared'
      : failed
        ? `Latest attempt ${whenPrepared(failed.at)}${failed.selected ? ` · previous version ${whenPrepared(failed.selected.at)}` : ''}`
        : sync === 'never'
          ? 'No content update yet'
          : `Updated ${whenPrepared(sync.at)}`;
  return { badge, connection, content };
}
