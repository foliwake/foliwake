// The engine's checks of what the optional view methods return (foliwake/plugin-api): `readItem` as a
// readPage result plus `unchanged` and image sizes, `openMedia` as a readMedia result, `statItem` as a
// current revision or a readPage `missing` or `error` result.
import type { ItemResult, ItemStat, MediaSize } from './plugin-api.js';
import { type Checked, validatePageResult } from './validate.js';

export { validateMediaResult as validateOpenedMedia } from './validate.js';

const MAX_REVISION = 1000;
const MAX_SIDE = 100_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isSide = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_SIDE;

/** `mediaSizes` of a ready item: each a handle of its media and a positive whole size. */
function checkSizes(value: unknown, handles: ReadonlySet<string>): Checked<MediaSize[] | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(value)) return { ok: false, problem: 'mediaSizes must be a list' };
  const sizes: MediaSize[] = [];
  for (const size of value) {
    const fits = isRecord(size) && typeof size.handle === 'string' && handles.has(size.handle);
    if (!fits || !isSide(size.width) || !isSide(size.height)) {
      return { ok: false, problem: 'every media size needs a handle of the page and a positive width and height' };
    }
    sizes.push({ handle: size.handle as string, width: size.width as number, height: size.height as number });
  }
  return { ok: true, value: sizes };
}

/** The optional `viewRevision` of a ready item: a short, non-empty text. */
function checkViewRevision(value: unknown): Checked<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value === 'string' && value !== '' && value.length <= MAX_REVISION) return { ok: true, value };
  return { ok: false, problem: 'viewRevision must be a non-empty text of at most 1000 characters' };
}

/** A ready readItem result: the readPage page plus its optional mediaSizes and viewRevision. */
function checkReadyItem(
  page: Extract<ItemResult, { kind: 'ready' }>,
  value: Record<string, unknown>,
): Checked<ItemResult> {
  const handles = new Set(page.media.map((reference) => reference.handle));
  const sizes = checkSizes(value.mediaSizes, handles);
  if (!sizes.ok) return sizes;
  const viewRevision = checkViewRevision(value.viewRevision);
  if (!viewRevision.ok) return viewRevision;
  const result: Extract<ItemResult, { kind: 'ready' }> = { ...page };
  if (sizes.value !== undefined) result.mediaSizes = sizes.value;
  if (viewRevision.value !== undefined) result.viewRevision = viewRevision.value;
  return { ok: true, value: result };
}

/** A readItem result for `request` (nativeId and pageId must match it). */
export function validateItemResult(value: unknown, request: { nativeId: string; pageId: string }): Checked<ItemResult> {
  if (!isRecord(value)) return { ok: false, problem: 'readItem must return a result object' };
  if (value.kind === 'unchanged') {
    if (value.nativeId !== request.nativeId) return { ok: false, problem: 'readItem answered for another item' };
    const { revision } = value;
    if (typeof revision !== 'string' || revision === '' || revision.length > MAX_REVISION) {
      return { ok: false, problem: 'an unchanged item needs its revision' };
    }
    return { ok: true, value: { kind: 'unchanged', nativeId: request.nativeId, revision } };
  }
  const page = validatePageResult(value, request);
  if (!page.ok || page.value.kind !== 'ready') return page;
  return checkReadyItem(page.value, value);
}

/** A `current` statItem answer for `nativeId`. */
function checkCurrent(value: Record<string, unknown>, nativeId: string): Checked<ItemStat> {
  if (value.nativeId !== nativeId) return { ok: false, problem: 'statItem answered for another item' };
  const { revision, viewable } = value;
  const text = typeof revision === 'string' && revision !== '' && revision.length <= MAX_REVISION;
  if (revision !== null && !text) return { ok: false, problem: 'a current item needs its revision or null' };
  if (typeof viewable !== 'boolean') return { ok: false, problem: 'a current item says whether it is viewable' };
  return { ok: true, value: { kind: 'current', nativeId, revision, viewable } };
}

/** A statItem answer for `request`: `current`, or a readPage `missing` or `error` result. */
export function validateItemStat(value: unknown, request: { nativeId: string }): Checked<ItemStat> {
  if (!isRecord(value)) return { ok: false, problem: 'statItem must return a result object' };
  if (value.kind === 'current') return checkCurrent(value, request.nativeId);
  const refused = { ok: false, problem: 'statItem answers current, missing or error' } as const;
  if (value.kind === 'ready') return refused;
  const page = validatePageResult(value, { nativeId: request.nativeId, pageId: '' });
  if (!page.ok || page.value.kind === 'ready') return page.ok ? refused : page;
  return { ok: true, value: page.value };
}
