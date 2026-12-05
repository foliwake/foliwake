// Status texts of a content source on Sources: the compact status, the page count of the preview and a
// diagnostic without its machine code. Pure (no React): test/admin-ui/source-status.test.js runs it in node.
import type { ReleaseView, SourceView } from '../../api/types';
import { whenPrepared } from '../when';
import { PUSH_COMMAND, awaitingPush } from './cli-push';

export type View = Extract<ReleaseView, { available: true }>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** How many pages of this source the current preview has (live-only pages are not counted). */
export function pageTotal(view: View, sourceId: string): number {
  return view.pages.filter((p) => p.source === sourceId && p.state !== 'live-only').length;
}

/** Pages of this source in the current preview (live-only pages and pages available remotely are not counted). */
export function pageCount(view: View, sourceId: string): string {
  return `${plural(pageTotal(view, sourceId), 'page')} in the current preview`;
}

/** «7 pages»: the count of the row's subtitle. */
export const pagesWord = (n: number): string => plural(n, 'page');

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

type Badge = { kind: 'good' | 'warning' | 'neutral' | 'info'; text: string };
type FailedSync = Extract<SourceView['states']['sync'], { failed: true }>;

function failedOf(source: SourceView): FailedSync | null {
  const sync = source.states.sync;
  return sync !== 'never' && 'failed' in sync ? sync : null;
}

/** The badge of a source that can run: what its content is now. */
function contentBadge(source: SourceView, view: View | null): Badge {
  if (awaitingPush(source)) return { kind: 'neutral', text: 'Nothing sent yet' };
  if (failedOf(source)) return { kind: 'warning', text: 'Update failed' };
  if (source.mode === 'working-folder') {
    return view?.preview ? { kind: 'good', text: 'In the preview' } : { kind: 'neutral', text: 'No preview yet' };
  }
  if (source.states.sync === 'never') return { kind: 'neutral', text: 'Not fetched yet' };
  if (view?.preview?.inputs?.[source.id]) return { kind: 'good', text: 'Content available' };
  if (view?.preview && view.preview.inputs === null) return { kind: 'neutral', text: 'Preview inputs not recorded' };
  return { kind: 'info', text: 'Fetched, not in the preview' };
}

function badgeOf(source: SourceView, view: View | null): Badge {
  if (source.states.plugin === 'disabled') return { kind: 'neutral', text: 'Disabled by configuration' };
  if (source.states.plugin !== 'installed') return { kind: 'warning', text: 'Plugin unavailable' };
  if (!source.enabled) return { kind: 'neutral', text: 'Paused' };
  return contentBadge(source, view);
}

function connectionOf(source: SourceView): string {
  const { check, config } = source.states;
  if (awaitingPush(source)) return 'Nothing to check before the first push';
  if (check === 'never') return 'Not checked';
  const stale = config.revision !== null && check.configRevision !== config.revision;
  const since = stale ? ' · settings changed since' : '';
  if (check.ok) return `Passed ${whenPrepared(check.at)}${since}`;
  if (check.code === 'SOURCE_UNSUPPORTED') return 'Not supported on this server';
  return `Failed ${whenPrepared(check.at)}${since}`;
}

function contentOf(source: SourceView, view: View | null): string {
  if (source.mode === 'working-folder') {
    return view?.preview ? `Read ${whenPrepared(view.preview.at)}` : 'Read when the preview is prepared';
  }
  if (awaitingPush(source)) return `Pages arrive with ${PUSH_COMMAND}`;
  const failed = failedOf(source);
  if (failed) {
    const previous = failed.selected ? ` · previous version ${whenPrepared(failed.selected.at)}` : '';
    return `Latest attempt ${whenPrepared(failed.at)}${previous}`;
  }
  const sync = source.states.sync;
  return sync === 'never' ? 'No content update yet' : `Updated ${whenPrepared(sync.at)}`;
}

/**
 * The approved compact status: ONE badge for the most useful evidenced state, then the connection
 * check and the content update with their times. Unknown or stale evidence says so; a passed check
 * is never shown as fetched content. The four separate facts are in the details.
 */
export function statusParts(
  source: SourceView,
  view: View | null,
): { badge: Badge; connection: string; content: string } {
  return { badge: badgeOf(source, view), connection: connectionOf(source), content: contentOf(source, view) };
}
