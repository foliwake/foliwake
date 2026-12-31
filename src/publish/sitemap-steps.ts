// The sitemap of site.yaml in the operations that make a site release for live: built from the final pair of content
// and code each time, never copied, also by a rollback and after a rebase. A site without the line costs nothing
// here: no request, no field. The files are stored and no route serves them yet.
import { accessRulesOf } from '@foliwake/release-formats/advertised';
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import { SITEMAP_TYPE, sitemapKey } from '@foliwake/release-formats/indexes';
import {
  type SitemapManifest,
  parseSitemapManifest,
  sitemapManifestKey,
} from '@foliwake/release-formats/sitemap-files';
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';

import * as timings from '../observability/timings.js';
import { digestBytes } from '../shared/canonical.js';
import type { CompilationCode } from './compilation-code.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { boundedUploads } from './receipts.js';
import {
  type CodeReleaseId,
  type ContentReleaseRecord,
  type SiteReleaseRecord,
  JSON_TYPE,
  codeFileKey,
  codeReleaseKey,
} from './records.js';
import { type SitemapBuild, type SitemapPlan, type SitemapSide, planSitemap } from './sitemap-build.js';
import { type LiveSitemap, widerSitemap } from './sitemap-wider.js';
import type { UploadSession } from './upload-session.js';

type Entries = ContentReleaseRecord['entries'];

/** A pair of content and code. `setting`: its `sitemap` line, when the caller has read the code. */
interface Pair {
  code: CodeReleaseId;
  entries: Entries;
  setting?: SitemapSetting | null;
}

export interface SitemapStepOptions extends Pick<CompilationCode, 'chromeOf' | 'sitemapOf'> {
  closedWithoutRules: boolean;
  uploadSession: (expected?: ReadonlySet<string>) => UploadSession;
  forEachBounded: ReturnType<typeof boundedUploads>['forEachBounded'];
}

type SideOf = (pair: Pair) => Promise<SitemapSide | null>;

/** Reads what the sitemap of a pair depends on; null: its code asks for none. */
function sideReader({ store, readRecord }: PublisherCore, steps: SitemapStepOptions): SideOf {
  const { chromeOf, sitemapOf, closedWithoutRules } = steps;

  async function accessOf(code: CodeReleaseId) {
    const { files } = await readRecord('code-release', codeReleaseKey(code));
    const accessDigest = Object.hasOwn(files, ACCESS_FILE) ? files[ACCESS_FILE]! : null;
    // A store that cannot answer throws here: only an object that is not there is a missing file.
    const object = accessDigest === null ? null : await store.get(codeFileKey(code, ACCESS_FILE));
    return { accessDigest, access: accessRulesOf(accessDigest, object?.status === 'ok' ? object.body : null) };
  }

  return async ({ code, entries, setting }) => {
    const asked = setting === undefined ? await sitemapOf(code) : setting;
    if (asked === null) return null;
    return { setting: asked, entries, ...(await accessOf(code)), chrome: await chromeOf(code), closedWithoutRules };
  };
}

function planOf(side: SitemapSide, code: CodeReleaseId, origin: string | null): Promise<SitemapPlan> {
  if (side.access.state === 'unreadable') {
    const message = `Code release ${code}: ${side.access.problem}; no sitemap can be built from it.`;
    throw new PublishError('PUBLISH_INDEX_INVALID', message);
  }
  return timings.phase('sitemap.build', async () => planSitemap(side, origin));
}

/** The upload of the files, before the site release that names them. */
function sitemapUploads({ store }: PublisherCore, { uploadSession, forEachBounded }: SitemapStepOptions) {
  // What live has now. Without it every file is sent: the store refuses a second copy.
  async function liveManifest(live: LiveState): Promise<SitemapManifest | null> {
    const digest = live.sr.sitemap_files?.manifest;
    if (digest === undefined) return null;
    const object = await store.get(sitemapManifestKey(digest));
    if (object.status !== 'ok' || digestBytes(object.body) !== digest) return null;
    return parseSitemapManifest(object.body);
  }

  return async function upload({ manifest, files }: SitemapBuild, live: LiveState): Promise<void> {
    const known = await liveManifest(live);
    const digests = known === null ? [] : [known.index, ...known.parts.map(([, digest]) => digest)];
    // The files of live are looked at before anything is sent, and one that is gone is stored again.
    const session = uploadSession(new Set(digests.map((digest) => sitemapKey(digest))));
    await forEachBounded(files, async ({ digest, bytes }) => {
      await session.put(sitemapKey(digest), bytes, SITEMAP_TYPE);
    });
    await session.put(sitemapManifestKey(manifest.digest), manifest.bytes, JSON_TYPE);
  };
}

const isRollback = ({ kind }: PublishIntent): boolean => kind === 'rollback_full' || kind === 'rollback_code';

/** The live release for the question of a rollback (sitemap-wider.ts). */
async function liveSitemapOf(sideOf: SideOf, { srId, sr, cr }: LiveState): Promise<LiveSitemap> {
  const isShown = sr.sitemap_files !== undefined;
  const sitemap = isShown ? await sideOf({ code: sr.code_release, entries: cr.entries }) : null;
  return { id: srId, entries: cr.entries, sitemap };
}

export function sitemapSteps(core: PublisherCore, options: SitemapStepOptions) {
  const sideOf = sideReader(core, options);
  const upload = sitemapUploads(core, options);

  async function refuseWider(intent: PublishIntent, live: LiveState, side: SitemapSide, build: SitemapBuild) {
    const wider = widerSitemap(await liveSitemapOf(sideOf, live), side, build);
    if (wider === null || wider.accept === intent.accept_wider_sitemap) return;
    intent.wider_sitemap = wider;
    throw new PublishError(
      'SITEMAP_WIDER',
      `After this rollback the sitemap would name ${wider.count} page(s) that live does not show in it now. ` +
        'Live is unchanged. Look at the pages, and confirm exactly this result to go on.',
    );
  }

  /**
   * The sitemap of the release `sr` is about to be: its files stored, its field set. A rollback that would show more
   * than live does is refused here, before anything of the release is live. `setting`: the line of the release's code,
   * when the caller has read it.
   */
  async function releaseSitemap(
    intent: PublishIntent,
    sr: SiteReleaseRecord,
    live: LiveState,
    entries: Entries,
    setting?: SitemapSetting | null,
  ): Promise<void> {
    const side = await sideOf({ code: sr.code_release, entries, ...(setting === undefined ? {} : { setting }) });
    if (side === null) return;
    const { build } = await planOf(side, sr.code_release, intent.live_origin ?? null);
    if (build) {
      if (isRollback(intent)) await refuseWider(intent, live, side, build);
      await timings.phase('sitemap.upload', () => upload(build, live));
      sr.sitemap_files = build.entry;
    }
    // Every page names its canonical address, which moved with the origin.
    const isMoved = sr.sitemap_files?.origin !== live.sr.sitemap_files?.origin;
    if (isMoved) required(intent.invalidation, 'invalidation', intent).all_html = true;
  }

  /**
   * Whether live's own content and code would have another sitemap now: its address changed, or was set or removed.
   * Then an operation that changes nothing else still makes a release.
   */
  async function isSitemapStale(
    intent: PublishIntent,
    { sr, cr }: LiveState,
    setting?: SitemapSetting | null,
  ): Promise<boolean> {
    const code = sr.code_release;
    const side = await sideOf({ code, entries: cr.entries, ...(setting === undefined ? {} : { setting }) });
    if (side === null) return false;
    const { build } = await planOf(side, code, intent.live_origin ?? null);
    return build?.entry.manifest !== sr.sitemap_files?.manifest;
  }

  return { releaseSitemap, isSitemapStale };
}
