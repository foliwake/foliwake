// What a sync checks pages against: the block definitions, the page settings and the reference tables of the live code
// release, read from the site's store.
import type { RedirectSource, SiteConfig } from '@foliwake/release-formats/site-config';

import type { BlockPack } from '../content/pack.js';
import { type PageReferences, UNDECLARED_REFERENCES } from '../content/reference-resolve.js';
import { phase } from '../observability/timings.js';
import type { Store } from '../store/types.js';

/** What a sync reads from the live code release. */
export interface LiveSiteCode {
  redirects?: RedirectSource[];
  pack: BlockPack | null;
  problem?: string;
  /** The default dialect of its site.yaml; absent with no default. */
  authoringDefault?: string;
  /** The `links.external` globs of its site.yaml: links to those pages are not reported. */
  externalLinks?: string[];
  /** The `readers` of its site.yaml: the right of closed blocks; absent with none. */
  readers?: SiteConfig['readers'];
  /**
   * Its inline reference tables (content-components.md §3.7); absent when they could not be read
   * (then not checked).
   */
  references?: PageReferences;
  /** The code release all of this was read from; absent when there is none (then `problem` says why). */
  codeRelease?: string;
}

// The site block definitions of the live code release: what a sync checks `blocks-v2`
// pages against, as preview and publication compile them. A problem (no live release yet, the
// store unreadable, an invalid release) becomes the message of the pages' BLOCKS_PACK_MISSING.
export async function readLiveSiteCode(store: Pick<Store, 'get'>): Promise<LiveSiteCode> {
  try {
    const { readCodeBlocks, readCodeSiteConfig } = await import('../publish/code.js');
    const { LIVE_KEY, siteReleaseKey, trustRecord } = await import('../publish/records.js');
    const json = async (key: string): Promise<unknown> => {
      const object = await store.get(key);
      return object.status === 'ok' ? (JSON.parse(object.body.toString('utf8')) as unknown) : null;
    };
    const ref = await json(LIVE_KEY);
    if (ref === null)
      return {
        pack: null,
        problem:
          'The site has no live code release yet, so its site blocks are not defined: preview the site with its ' +
          'code, or run `foliwake code prepare`. Either makes release 1 from it, which is live at once.',
        references: UNDECLARED_REFERENCES,
      };
    const release = trustRecord('site-release', await json(siteReleaseKey(trustRecord('site-ref', ref).site_release)));
    const pack = await phase('code.blocks', () => readCodeBlocks(store, release.code_release));
    const settings = await readCodeSiteConfig(store, release.code_release);
    const { authoring: authoringDefault, externalLinks, redirects, readers } = settings;
    // What pages are compiled with besides the blocks: the default dialect, external links and reference tables.
    const dialect = authoringDefault === null ? { externalLinks } : { authoringDefault, externalLinks };
    const references = await liveReferences(store, release.code_release, json);
    const tables = redirects ? { redirects } : {};
    const closed = readers ? { readers } : {};
    const authoring = { ...dialect, ...references, ...tables, ...closed, codeRelease: release.code_release };
    return pack
      ? { pack, ...authoring }
      : {
          pack: null,
          problem:
            `The live code release ${release.code_release} defines no site blocks ` +
            '(components/<name>/<name>.json): promote site code that defines them.',
          ...authoring,
        };
  } catch (error) {
    return {
      pack: null,
      problem:
        'The site blocks of the live code release could not be read: ' +
        `${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// The reference tables of the live code, as `{ references }`; nothing when they cannot be read (a
// damaged release fails preview and publication anyway, which say why; the sync only goes without
// the reference checks).
async function liveReferences(
  store: Pick<Store, 'get'>,
  codeRelease: string,
  json: (key: string) => Promise<unknown>,
): Promise<{ references?: PageReferences }> {
  const { readCodeReferences } = await import('../publish/compilation-code.js');
  const { codeReleaseKey } = await import('../publish/records.js');
  const id = codeRelease as `cd_${string}`;
  try {
    return { references: await readCodeReferences(store, id, await json(codeReleaseKey(id))) };
  } catch {
    return {};
  }
}
