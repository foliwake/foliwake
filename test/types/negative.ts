// Negative type tests, checked by `pnpm typecheck`
// and never emitted or run. Each `@ts-expect-error` must be a real compile
// error: if a boundary stops being enforced, tsc reports the directive as
// unused and the typecheck fails.
import { codeReleaseKey, contentReleaseKey, siteReleaseKey } from '../../src/publish/records.js';
import type { CodeReleaseId, ContentReleaseId, SiteReleaseId } from '../../src/publish/records.js';
import type { RawSiteConfig, Site } from '../../src/sites/config.js';
import { createSiteContext } from '../../src/sites/context.js';
import type { GetResult, Store } from '../../src/store/index.js';

declare const content: ContentReleaseId;
declare const code: CodeReleaseId;
declare const site: SiteReleaseId;
declare const text: string;

// 1. Release IDs cannot be interchanged (and a plain string is not an ID).
codeReleaseKey(code);
contentReleaseKey(content);
siteReleaseKey(site);
// @ts-expect-error a content release ID is not a code release ID
codeReleaseKey(content);
// @ts-expect-error a code release ID is not a content release ID
contentReleaseKey(code);
// @ts-expect-error a site release ID is not a code release ID
codeReleaseKey(site);
// @ts-expect-error an unchecked string is not a site release ID
siteReleaseKey(text);

// 2. Store results must be narrowed before the body or token is used.
declare const store: Store;
async function readBody(): Promise<Buffer | null> {
  const result: GetResult = await store.get('refs/live.json');
  // @ts-expect-error `body` exists only on the 'ok' variant
  void result.body;
  if (result.status !== 'ok') return null;
  return result.body; // narrowed
}
void readBody;
async function casToken(bytes: Uint8Array, token: string): Promise<string | null> {
  const written = await store.putIfMatch('refs/live.json', bytes, token);
  // @ts-expect-error `token` exists only after a successful CAS
  void written.token;
  return written.status === 'ok' ? written.token : null;
}
void casToken;

// 3. Incomplete configuration cannot be passed where a resolved site is required.
declare const raw: RawSiteConfig;
declare const resolved: Site;
// @ts-expect-error the raw file entry has no resolved paths, storage target or credentials
void createSiteContext(raw);
// @ts-expect-error a resolved Site whose credentials were not asserted (selectSite/assertCredentials) is not enough
void createSiteContext(resolved);
// @ts-expect-error a partial object is not a resolved site
void createSiteContext({ id: 'a', stateDir: '/tmp/a' });
