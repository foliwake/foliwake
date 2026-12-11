// What an author's view keeps in this process's memory, and nowhere else (a cache: after a restart the next
// view reads the document again):
// - the last rendering of a document per (site, document, tab, code), reused while the document is still
//   at the same revision (the plugin answers `unchanged` after its cheap check, against the rendering's
//   `viewRevision` when the plugin gave one) and for at most KEEP_MS, which is shorter than the life of the
//   image handles it names;
// - the images each rendering named, so `authors.viewMedia` serves only those, from the source that read them;
// - the renderings in flight: a second view of the same document waits for the first (one read at a time).
import type { ViewAnswer } from './schemas.js';

/** How long a rendering is reused (its image handles live 25 minutes). */
export const KEEP_MS = 20 * 60 * 1000;
const MAX_ENTRIES = 64;
const MAX_BYTES = 32 * 1024 * 1024;

export interface KeptView {
  at: number;
  readAt: number;
  /** The plugin's `viewRevision` of the content rendered (foliwake/plugin-api), or null when it gave none. */
  viewRevision: string | null;
  answer: ViewAnswer;
}

/** How a rendering was read: when the read started, and the plugin's mark of the content it read. */
export interface ViewRead {
  readAt: number;
  viewRevision: string | null;
}

const kept = new Map<string, KeptView>();
const inFlight = new Map<string, Promise<ViewAnswer>>();
/** (site, document) → the source that read it and the handles its renderings named. */
const images = new Map<string, { source: string; handles: Set<string>; at: number }>();

export const viewKey = (parts: readonly (string | null)[]): string => JSON.stringify(parts);

const bytesKept = (): number => [...kept.values()].reduce((sum, view) => sum + view.answer.html.length, 0);

/** The rendering kept under `key`, while it is young enough. */
export function keptView(key: string, now = Date.now()): KeptView | null {
  const view = kept.get(key);
  if (!view || now - view.at >= KEEP_MS) return null;
  return view;
}

/** Keeps a rendering (the oldest go first, by count and by size) and remembers its images. */
export function keepView(key: string, answer: ViewAnswer, read: ViewRead, now = Date.now()): void {
  kept.delete(key);
  kept.set(key, { at: now, ...read, answer });
  while (kept.size > MAX_ENTRIES || (kept.size > 1 && bytesKept() > MAX_BYTES)) kept.delete(kept.keys().next().value as string);
  const owner = viewKey([answer.site, answer.document]);
  const known = images.get(owner);
  const handles = known && known.source === answer.source ? known.handles : new Set<string>();
  for (const image of answer.media) handles.add(image.handle);
  images.delete(owner);
  images.set(owner, { source: answer.source, handles, at: now });
  while (images.size > MAX_ENTRIES * 4) images.delete(images.keys().next().value as string);
}

/** The source that named `handle` for the document in a recent view, or null. */
export function imageSource(site: string, document: string, handle: string, now = Date.now()): string | null {
  const known = images.get(viewKey([site, document]));
  if (!known || now - known.at >= KEEP_MS || !known.handles.has(handle)) return null;
  return known.source;
}

/** `render()` once per key at a time: a second caller gets the first one's answer. */
export function coalesced(key: string, render: () => Promise<ViewAnswer>): Promise<ViewAnswer> {
  const running = inFlight.get(key);
  if (running) return running;
  const started = render().finally(() => inFlight.delete(key));
  inFlight.set(key, started);
  return started;
}

/** Tests only: forget everything kept. */
export function forgetViews(): void {
  kept.clear();
  inFlight.clear();
  images.clear();
}
