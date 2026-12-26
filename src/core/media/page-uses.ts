// The pages of a source as a channel's release holds them: the digest of their HTML, and what they took from the
// catalog by their own bindings (docs/contracts/media-catalog.md §7.1). For work that has to prove that a release
// shows what another did, such as `foliwake asset import`. Nothing is resolved or rendered now: an answer says what the
// release was built from, whatever became of the items since.
import type { z } from 'zod';

import { readUses } from '../../bindings/store.js';
import type { AssetUse, AssetVersion } from '../../content/page-assets.js';
import { recordedPreview } from '../../operations/recorded-preview.js';
import {
  type ContentReleaseRecord,
  PREVIEW_PREFIX,
  type SiteReleaseId,
  type SiteReleaseRecord,
  contentReleaseKey,
  createRecordReader,
  siteReleaseKey,
} from '../../publish/records.js';
import type { Digest } from '../../shared/canonical.js';
import { refusal } from '../errors.js';
import { readRefs } from '../pages/release-sides.js';
import { keptOr } from '../pages/view-cache.js';
import { sourcesOf } from '../pages/view.js';
import type { CoreRuntime } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import type { Media } from './access.js';
import { readableOf } from './lookup.js';
import type { PageUses, pageUsesInput } from './schemas.js';

type Input = z.output<typeof pageUsesInput>;
type Page = PageUses['pages'][number];

interface BuiltPage extends Pick<Page, 'id' | 'path' | 'body' | 'markdown'> {
  assets: { versions: Record<string, AssetVersion>; uses: Digest } | null;
}

/** The pages of one answer, and so how many uses records are read for it. */
const PAGES_AT_ONCE = 100;
const RECORDS_AT_ONCE = 16;

const releaseChanged = () =>
  refusal('MEDIA_RELEASE_CHANGED', 'conflict', 'The channel shows another release since it was read; read it again.');

async function entriesOf({ store }: Media, channel: Input['channel'], release: SiteReleaseId) {
  const prefix = channel === 'preview' ? PREVIEW_PREFIX : '';
  const read = createRecordReader(store);
  const site = (await read(siteReleaseKey(release, prefix))) as SiteReleaseRecord;
  return ((await read(contentReleaseKey(site.content_release, prefix))) as ContentReleaseRecord).entries;
}

/** How the preview was made. Asked each time: its record is complete only some moments after its release shows. */
async function madeOf({ config, site }: Media, release: string, source: string, pages: readonly BuiltPage[]) {
  const recorded = await recordedPreview(config.dbPath, release);
  if (recorded === null) return null;
  const prepared = new Set(recorded.pages);
  const revision = recorded.inputs?.[source]?.revision ?? null;
  return {
    revision: revision && scrubberFor(site.privateValues)(revision),
    whole: pages.every(({ id }) => prepared.has(id)),
  };
}

/** Every page of the source in the release, by path; read once, since a release never changes. */
async function readSourcePages(media: Media, channel: Input['channel'], release: string, source: string) {
  const entries = await entriesOf(media, channel, release as SiteReleaseId);
  const sourceOf = await sourcesOf(media.config);
  const pages: BuiltPage[] = [];
  for (const [path, { page_id: id, body, markdown = null, metadata }] of Object.entries(entries)) {
    if ((sourceOf(id) ?? source) !== source) continue;
    const { assets = null } = metadata as { assets?: BuiltPage['assets'] };
    pages.push({ id, path, body, markdown, assets });
  }
  return pages.sort((a, b) => (a.path < b.path ? -1 : 1));
}

type UsedItem = NonNullable<Page['uses']>[number];

/** A use as its page bound it; an item the caller may not read is not named. */
function usedItem(readable: ReadonlySet<string>, versions: Record<string, AssetVersion>, use: AssetUse): UsedItem {
  const { occ, as, to } = use;
  const [item, n] = to.split('@') as [string, string];
  if (!readable.has(item)) return { occ, as: null, item: null, version: null, sha256: null };
  return { occ, as, item, version: Number(n), sha256: versions[to]?.sha256 ?? null };
}

async function usesOf({ store }: Media, readable: ReadonlySet<string>, { assets }: BuiltPage) {
  if (assets === null) return [];
  const record = await readUses(store, 'assets', assets.uses);
  if (record === null) return null;
  const { uses } = JSON.parse(Buffer.from(record).toString('utf8')) as { uses: AssetUse[] };
  return uses.map((use) => usedItem(readable, assets.versions, use));
}

async function answered(media: Media, built: readonly BuiltPage[]): Promise<Page[]> {
  const bound = built.flatMap(({ assets }) => Object.keys(assets?.versions ?? {}));
  const ids = new Set(bound.map((version) => version.split('@')[0]!));
  const readable = ids.size === 0 ? ids : readableOf(media, (await media.catalog.read()).state, ids);
  const pages: Page[] = [];
  for (let at = 0; at < built.length; at += RECORDS_AT_ONCE) {
    const some = built.slice(at, at + RECORDS_AT_ONCE).map(async (page) => {
      const { id, path, body, markdown } = page;
      return { id, path, body, markdown, uses: await usesOf(media, readable, page) };
    });
    pages.push(...(await Promise.all(some)));
  }
  return pages;
}

export async function readPageUses(runtime: CoreRuntime, media: Media, input: Input): Promise<PageUses> {
  const { channel, source, release, after = '' } = input;
  const shown = (await readRefs(media.store))[channel];
  if (release !== undefined && release !== shown) throw releaseChanged();
  if (source === undefined || shown === null) return { release: shown, made: null, pages: [], next: null };
  const key = JSON.stringify(['media.pageUses', channel, shown, source]);
  const pages = await keptOr(runtime, media.site.id, key, () => readSourcePages(media, channel, shown, source));
  const made = channel === 'preview' ? await madeOf(media, shown, source, pages) : null;
  const rest = pages.filter(({ path }) => path > after);
  const some = rest.slice(0, PAGES_AT_ONCE);
  const next = some.length < rest.length ? some.at(-1)!.path : null;
  return { release: shown, made, pages: await answered(media, some), next };
}
