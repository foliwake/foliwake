// The author catalog on preview (BLOCK_CATALOG_PATH):
// the blocks of the code release the preview is paired with, each with the
// Markdown of its examples and the engine's HTML of them. BLOCK_CATALOG_PATH is
// the navigator (a sidebar of the blocks, release-formats/catalog-nav.ts);
// BLOCK_CATALOG_PATH/<name> is one block, composed in that release's page shell
// (its stylesheets and loader, so the blocks look and behave as on a page), and
// the navigator shows it in a frame. The engine rendered it when the code release was
// prepared (BLOCK_CATALOG_FILE); nothing is rendered here. Preview only, behind
// the preview's credentials and access rules like any preview path; the plain
// preview host only (a branch host serves pages of its branch).
import type { ContentEntry, SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { BLOCK_CATALOG_FILE, BLOCK_CATALOG_PATH, blockComponents, catalogBlock, parseBlockCatalog, renderAuthorBlock, renderAuthorNavigator } from '@foliwake/release-formats/block-catalog';
import { composeReleasePage } from '@foliwake/release-formats/release-page';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { readChannelRef, readCodeJson, readCodeRelease, readOptionalDescriptor, readShell, readSiteRelease } from './release-reads.js';
import { DIAGNOSTIC_HEADERS, type Exchange, NOT_FOUND_PAGE, answerNotPublished, diagnosticsPage, send } from './responses.js';

export { BLOCK_CATALOG_PATH } from '@foliwake/release-formats/block-catalog';

const NAME = /^[a-z][a-z0-9-]*$/;

/** `pathname` is BLOCK_CATALOG_PATH (the navigator) or BLOCK_CATALOG_PATH/<name> (one block). */
export async function serveBlockCatalog(state: HandlerState, exchange: Exchange, pathname: string, pinnedRef?: SiteRefRecord): Promise<void> {
  const name = pathname === BLOCK_CATALOG_PATH ? null : pathname.slice(BLOCK_CATALOG_PATH.length + 1);
  if (name !== null && !NAME.test(name)) return send(state, exchange, 404, { ...DIAGNOSTIC_HEADERS, 'Cache-Control': 'no-store' }, NOT_FOUND_PAGE);
  const siteRef = pinnedRef ?? (await readChannelRef(state));
  if (!siteRef) return answerNotPublished(state, exchange);
  const codeReleaseId = (await readSiteRelease(state, siteRef.site_release)).code_release;
  const codeRelease = await readCodeRelease(state, codeReleaseId);
  const headers = { ...DIAGNOSTIC_HEADERS, 'Cache-Control': 'no-store', 'X-Code-Release': codeReleaseId };
  if (!Object.hasOwn(codeRelease.files, BLOCK_CATALOG_FILE)) {
    const page = diagnosticsPage('No block catalog', [
      `Code release ${codeReleaseId} has no block examples.`,
      'A developer adds them as components/<name>/<name>.example.md (see foliwake dev, /_dev/blocks); the next code release brings the catalog.',
    ]);
    return send(state, exchange, 404, headers, page);
  }
  const catalog = parseBlockCatalog(await readCodeJson(state, codeReleaseId, BLOCK_CATALOG_FILE));
  if (!catalog) throw new Unavailable(`${BLOCK_CATALOG_FILE} of ${codeReleaseId} is not a block catalog`);
  const shell = await readShell(state, codeReleaseId, codeRelease.shell);
  const lang = shell.lang ?? 'en';
  if (name === null) {
    const html = renderAuthorNavigator(catalog, { lang });
    return send(state, exchange, 200, { ...headers, 'Content-Length': Buffer.byteLength(html) }, html);
  }
  const block = catalogBlock(catalog, name);
  if (!block) return send(state, exchange, 404, headers, NOT_FOUND_PAGE);
  const descriptor = codeRelease.component_assets ? await readOptionalDescriptor(state, codeReleaseId, codeRelease.component_assets) : null;
  const codeBase = `/code/${codeReleaseId}/`;
  // Not a content entry: only what the page shell reads of one.
  const entry = { metadata: { title: `${block.name} · Blocks`, description: null, lang, components: blockComponents(block) } } as unknown as ContentEntry;
  const body = Buffer.from(renderAuthorBlock(block, { lang, codeBase }), 'utf8');
  const html = composeReleasePage({ entry, codeBase, shell, htmlContract: codeRelease.html_contract, body, env: state.layout.env, descriptor });
  send(state, exchange, 200, { ...headers, 'Content-Length': Buffer.byteLength(html) }, html);
}
