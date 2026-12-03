// The work of `authors.view` and `authors.viewMedia` (router.ts checks the grant first): an author's view of
// ONE source document — read now through the source plugin's optional readItem (no scan, no listing),
// compiled with the site's live code, shown in its page shell with the problems in a banner. Read-only and
// idempotent: nothing is written to the store, the state database or a snapshot; renderings and image
// handles are kept in this process's memory only (cache.ts).
//
// Budget (fake Google with 60 ms per request, test/core/authors-view.test.js): a first view is the
// document's files.get, the folders up to the source root (remembered), documents.get and the version again;
// a repeat is files.get and documents.get of the revisionId alone (google-drive-markdown answers `unchanged`
// only while the Docs revisionId, which changes with every edit at once, and the Drive version, which lags
// behind edits but follows moves, are both those of the kept read); a view after an edit is those two, then
// documents.get and the version again (folders remembered).
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadRegistry } from '../../sources/registry.js';
import { sourceBlocksOf } from '../../sources/source-blocks.js';
import { openSourceMedia, viewSourceItem } from '../../sources/view-item.js';
import { siteHostsOf } from '../../sites/site-hosts.js';
import { credentialsOfRuntime } from '../credentials/uses.js';
import { CoreFailure, refusal } from '../errors.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import type { UpstreamSeams } from '../sources/probe-run.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { failedAnswer, readyAnswer } from './answer.js';
import { type KeptView, coalesced, imageSource, keepView, keptView, viewKey } from './cache.js';
import { readViewCode } from './live-code.js';
import { locateDocument } from './locate.js';
import type { ViewAnswer, viewInput } from './schemas.js';
import type { z } from 'zod';

type ViewInput = z.output<typeof viewInput>;

const scratchDir = (): string => path.join(tmpdir(), `foliwake-view-${process.getuid?.() ?? 'user'}`);

/** The source could not be asked (credentials, quota, network): a fixed text by its code. */
function sourceUnavailable(code: string, retryAfterMs: number | null): CoreFailure {
  if (code === 'SOURCE_RATE_LIMITED') {
    const wait = retryAfterMs === null ? '' : ` Try again in ${Math.ceil(retryAfterMs / 1000)} s.`;
    return new CoreFailure({ code: 'VIEW_SOURCE_BUSY', category: 'busy', retryable: true, message: `The source limits how often it can be read.${wait}` });
  }
  return new CoreFailure({ code: 'VIEW_SOURCE_UNAVAILABLE', category: 'unavailable', retryable: true, message: `The source of this document could not be read (${code}).` });
}

/** What the kept rendering tells the plugin, when `source` read it: its revisions and when it was read. */
function knownOf(kept: KeptView | null, source: string) {
  if (kept === null || kept.answer.source !== source) {
    return { knownRevision: null, knownReadAt: null, knownViewRevision: null };
  }
  return { knownRevision: kept.answer.revision, knownReadAt: kept.readAt, knownViewRevision: kept.viewRevision };
}

/** `upstream`: how the plugin reaches its upstream (tests: a local fake); absent: the public network. */
export async function sourceOptions(runtime: CoreRuntime, upstream: UpstreamSeams) {
  return { registry: await loadRegistry(), scratchDir: scratchDir(), cancelGraceMs: 2_000, credentials: credentialsOfRuntime(runtime), ...upstream };
}

/** The view of a document of the site. */
export async function viewDocument(runtime: CoreRuntime, site: CoreSite, input: ViewInput, upstream: UpstreamSeams = {}): Promise<ViewAnswer> {
  const started = Date.now();
  const config = await credentialedSite(runtime, site.id);
  const code = await readViewCode(config);
  const key = viewKey([site.id, input.document, input.tab ?? null, code.id]);
  return coalesced(key, async () => {
    const targets = await locateDocument(config, input.document);
    const kept = input.fresh === true ? null : keptView(key);
    const options = await sourceOptions(runtime, upstream);
    const site_ = { siteHosts: siteHostsOf(config), blocks: sourceBlocksOf(code.pack), authoringDefault: code.artifact.authoring };
    let supported = false;
    for (const target of targets) {
      const request = {
        nativeId: input.document,
        pageId: target.pageId,
        tab: input.tab ?? null,
        ...knownOf(kept, target.source.id),
        ...site_,
      };
      const reading = Date.now();
      const viewed = await viewSourceItem(config, target.source.id, request, options);
      const readMs = Date.now() - reading;
      if (viewed.ok === 'unsupported') continue;
      supported = true;
      if (viewed.ok === false) throw sourceUnavailable(viewed.code, viewed.retryAfterMs);
      const { result } = viewed;
      if (result.kind === 'missing') continue;
      if (result.kind === 'unchanged' && kept) {
        return { ...kept.answer, cached: true, timings: { totalMs: Date.now() - started, readMs, compileMs: 0 } };
      }
      const context = { site: site.id, document: input.document, target, code, scrub: scrubberFor(site.privateValues) };
      if (result.kind === 'error') return failedAnswer(context, result, started, readMs);
      if (result.kind !== 'ready') continue;
      const answer = await readyAnswer(context, result, started, readMs);
      keepView(key, answer, { readAt: reading, viewRevision: result.viewRevision ?? null });
      return answer;
    }
    if (!supported) throw refusal('VIEW_UNSUPPORTED', 'refused', 'No source of this site can show a single document (its plugin has no readItem).');
    throw refusal('VIEW_NOT_FOUND', 'not_found', 'This document is not part of a source of this site.');
  });
}

/** An image of a recent view of the document, from the source that read it. */
export async function viewImage(runtime: CoreRuntime, site: CoreSite, input: { document: string; handle: string }, upstream: UpstreamSeams = {}): Promise<{ mediaType: string; bytes: string }> {
  const source = imageSource(site.id, input.document, input.handle);
  const gone = () => refusal('VIEW_MEDIA_UNKNOWN', 'not_found', 'This image of the view has expired; reload the page.');
  if (source === null) throw gone();
  const config = await credentialedSite(runtime, site.id);
  const opened = await openSourceMedia(config, source, { nativeId: input.document, handle: input.handle }, await sourceOptions(runtime, upstream));
  if (opened.ok === 'unsupported') throw gone();
  if (opened.ok === false) throw sourceUnavailable(opened.code, opened.retryAfterMs);
  if (opened.result.kind === 'error') {
    if (opened.result.diagnostic.code === 'SOURCE_ITEM_MISSING') throw gone();
    throw sourceUnavailable(opened.result.diagnostic.code, opened.result.retryAfterMs);
  }
  return { mediaType: opened.result.mediaType, bytes: Buffer.from(opened.result.bytes).toString('base64') };
}
