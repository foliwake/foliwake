// Origin: serves the
// committed release of one channel from the store only: it never reads SQLite
// or the working directory. The channel pointer is read on every HTML request
// (no pointer cache); immutable records, bodies and proven asset eligibility
// may be cached.
//
// Channels are separate listeners, never path prefixes: a live origin reads
// only `refs/live.json` and unprefixed keys; a preview origin reads only
// `refs/preview.json` and `preview/` keys (code releases are shared), sends
// `no-store, private` everywhere and can require HTTP Basic credentials.
//
// Branch preview (contract §3.4.1): on the
// preview listener an explicit branch host `<label>.localhost[:port]` (multi-
// site: `<label>.<previewBaseHost>`) selects that branch's code selection —
// the default branch included. Each such page response reads refs/preview.json
// once and the branch ref once, checks html_contract compatibility and pins
// every code URL to the branch's code ID.
//
// Author review view:
// the PLAIN preview host (`localhost`, `127.0.0.1`, `<previewBaseHost>`) always
// serves the preview content pinned with the code recorded in the preview site
// release (the live code at preview time) — never branch-selected code, also
// after `branch bootstrap`. It is the address of the dashboard's "Open
// preview" links, and `publish --expect <preview site release>` binds exactly
// this content/code pair (X-Preview-Release, X-Code-Release). Preview code is
// eligible only through committed branch-selection history (of the requesting
// host's branch) or committed live history. The live listener ignores Host.
//
// Review binding (contract §3.4.1, 2026-11-06): a branch host's page has other code, so it names no
// bare release; X-Publish-Expect gives `sr_…@cd_…` for `publish --expect`, which is refused unless
// that code is the code going live. Its `.plain.html` and Markdown responses name no bare release either.
//
// Plain HTML URLs (docs/contracts/plain-html-urls.md): on both
// listeners `<page path>.plain.html` answers the page's stored body blob
// without the shell (plain-pages.ts), with narrower release checks than a page.
//
// Multi-site: startSitesOrigin routes
// one listener among configured sites by Host (live: exact live hosts;
// preview: `<previewBaseHost>` and `<label>.<previewBaseHost>`). Each site
// gets its own handler instance (own caches, own token); see sites-listener.ts.
// createOrigin/startOrigin keep the single-site behaviour above.
//
// This file holds the public exports only. Requests flow from listeners.ts and sites-listener.ts through
// handler.ts to the route files (assets, pages, branch-pages, plain-pages, markdown-pages, index-routes),
// which use responses, access, eligibility and the reads.
export { CACHE_PROBE_PATH } from '@foliwake/release-formats/delivery-paths';
export { COMPOSE_VERSION, composeReleasePage, insertAfterBodyStart } from '@foliwake/release-formats/release-page';
export {
  type BindCheck,
  DEFAULT_ORIGIN_HOST,
  MIN_PREVIEW_TOKEN_LENGTH,
  assertBindAllowed,
  assertSitesBindAllowed,
} from './bind-policy.js';
export { SiteBindingMismatchError } from './errors.js';
export { type BranchHost, branchHostOf, classifyPreviewHost } from './hosts.js';
export { createOrigin, startOrigin } from './listeners.js';
export { markdownPagePath } from './markdown-pages.js';
export type {
  AccessControl,
  AssetStreams,
  OriginOptions,
  OriginServer,
  OriginSite,
  SitesOrigin,
  SitesOriginOptions,
  StartOriginOptions,
  StartSitesOriginOptions,
  TlsOptions,
} from './options.js';
export { PLAIN_VERSION } from './plain-pages.js';
export {
  RANGES_ONLY_REFUSAL,
  type RangesOnlyAnswer,
  type RangesOnlyDecision,
  type RangesOnlyRefusal,
  decideRangesOnly,
  rangesOnlyAnswer,
  refusalAnswer,
  refusalByForm,
} from './ranges-only.js';
export { readGrants } from './read-context.js';
export { type ReaderGrantVerifier, createReaderGrantVerifier } from './reader-grant.js';
export type { ReaderProvider, ReaderRequest, ReaderResult } from './reader-provider.js';
export { type ReadLimits, WORKER_READ_LIMITS, createBoundedStore } from './read-limits.js';
export { BROKER_CONTRACT } from './broker-entrypoint.js';
export {
  type AbortedRead,
  type BrokerRefusal,
  type BrokerStreamResult,
  type BrokeredReadResult,
  type BrokeredStore,
  createBrokeredStore,
} from './broker-answers.js';
export { STREAM_LENGTH_HEADER, ifNoneMatchHits } from './responses.js';
export { plainPagePath } from './route-access.js';
export { normalizeHost } from './site-routes.js';
export { storeAssetStreams } from './store-asset-streams.js';
export {
  type ByteSpan,
  type SliceAnswer,
  type SliceSize,
  SLICES_HEADER,
  SLICE_BYTES,
  sliceAnswer,
  sliceSpan,
} from './slices.js';
export { createSitesOrigin, startSitesOrigin } from './sites-listener.js';
