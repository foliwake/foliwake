import { phase } from '../observability/timings.js';
import type { CredentialedSite, Site } from '../sites/config.js';
import { hasUsableStorage } from '../sites/local-project.js';
import type { PublishedPagesReader } from '../sources/identity.js';
import type { RecordOffer } from '../sources/provenance.js';
import type { LiveSiteCode } from './live-site-code.js';

// The site's published releases from its bucket (src/sources/provenance.ts storePagesReader).
// `records` (W2): the operation's shared immutable records (the publisher reuses what this read verified).
// A local project (no storage) has no published pages to read: null, as without credentials.
export function publishedPagesReader(config: Site, records: RecordOffer | null = null): PublishedPagesReader {
  return async (stopAt) => {
    if (!hasUsableStorage(config)) return null;
    const { openStoreToRead } = await import('../store/index.js');
    const { storePagesReader } = await import('../sources/provenance.js');
    return phase('store.published-pages', () =>
      storePagesReader(openStoreToRead(config.store), config.id, { records })(stopAt),
    );
  };
}

// Reuse the heads the page ledger already reads. Keep only the code IDs that might supply other inputs.
// A migration can introduce the first table or remove the last one while the other channel still needs it.
export function syncReaders(config: CredentialedSite, blocks: () => Promise<LiveSiteCode & { soft: true }>) {
  const codes = new Set<unknown>();
  const reader = publishedPagesReader(config, {
    offer(key, _bytes, head) {
      if (!head) return;
      // Waiting code may name a table that no snapshot has yet: its release has no redirects then.
      const isAsked = key.startsWith('preview/') ? head.preview_update === 'migration' : head.redirects;
      if (isAsked) codes.add(head.code_release);
    },
  });
  const publishedPages: PublishedPagesReader = (stopAt) => {
    codes.clear();
    return reader(stopAt);
  };
  async function siteBlocks() {
    const code = await blocks();
    if (code.redirects?.length) return code;
    const redirects = [];
    for (const id of codes) {
      if (id === code.codeRelease) continue;
      const { isCodeReleaseId, readCodeSiteConfig } = await import('../publish/code.js');
      if (!isCodeReleaseId(id)) continue;
      const { openStoreToRead } = await import('../store/index.js');
      const settings = await readCodeSiteConfig(openStoreToRead(config.store), id).catch(() => null);
      if (settings?.redirects) redirects.push(...settings.redirects);
    }
    return redirects.length ? { ...code, redirects } : code;
  }
  return { publishedPages, siteBlocks };
}
