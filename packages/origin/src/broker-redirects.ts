import { ACCESS_FILE, type AccessConfig } from '@foliwake/release-formats/access';
import { type CompiledGlob, globMatches } from '@foliwake/release-formats/query';
import { isFragmentPage, type SiteChrome } from '@foliwake/release-formats/site-chrome';
import { PREFIX_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { parts } from '@foliwake/release-formats/redirects';
import type { SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';
import type { Store } from '@foliwake/versioned-repository/store';
import type { BrokerPages } from './broker-chrome.js';
import { type BrokerRecords, ReadRefused } from './broker-records.js';
import { type RedirectLookup, allowedRedirect, lookupRule } from './redirect-lookup.js';
import { checkAccessFile } from './route-access.js';
import type { ServiceTokenVerifier } from './service-token.js';

export function brokerAccess(records: BrokerRecords, store: Pick<Store, 'get'>) {
  return async ({ code_release }: { code_release: string }): Promise<AccessConfig | null> => {
    const key = `code-releases/${code_release}.json`;
    const code = await records.readImmutable<{ files: Record<string, string> }>(key);
    if (!Object.hasOwn(code.files, ACCESS_FILE)) return null;
    const file = await store.get(`code/${code_release}/${ACCESS_FILE}`);
    if (file.status !== 'ok') throw new ReadRefused(`${ACCESS_FILE} of ${code_release} is missing`);
    const { config, problem } = checkAccessFile(file.body, code.files[ACCESS_FILE]);
    if (!config) throw new ReadRefused(`${ACCESS_FILE} of ${code_release} ${problem}`);
    return config;
  };
}

interface Policy {
  site: string;
  verifyToken: ServiceTokenVerifier;
  emergencyDeny: readonly CompiledGlob[];
}

/** Bind the lookup to live independently. No object read, stream or RPC reply exposes the table or row provenance. */
export function brokerRedirects(
  records: BrokerRecords,
  readAccess: ReturnType<typeof brokerAccess>,
  readChrome: (release: SiteReleaseRecord) => Promise<SiteChrome | null>,
  { site, verifyToken, emergencyDeny }: Policy,
): RedirectLookup {
  let cached: { code: string; config: AccessConfig | null } | undefined;
  return async (id, path, token) => {
    const current = await records.readLiveRef();
    if (!current || current.site_release !== id) throw new ReadRefused('Live release changed');
    const release = await records.readImmutable<SiteReleaseRecord>(`site-releases/${id}.json`);
    if (!release.redirects) return null;
    const rule = await lookupRule(records.table, release.redirects, path);
    // A cold /2 miss must pay the same access reads as a denied rule.
    if (!rule && release.redirects.format !== PREFIX_SCHEMA) return null;
    const code = release.code_release;
    if (cached?.code !== code) cached = { code, config: await readAccess(release) };
    if (!rule) return null;
    const allowed = await allowedRedirect(path, rule, {
      config: cached.config,
      denied: (address) => emergencyDeny.some((glob) => globMatches(glob, address)),
      token: async (address) => token !== null && verifyToken(token, { site, path: address }),
    });
    if (!allowed) return null;
    const key = `content-releases/${release.content_release}.json`;
    const { entries } = await records.readImmutable<{ entries: BrokerPages }>(key);
    if (Object.hasOwn(entries, path)) return null;
    if (rule.destination) {
      const target = parts(rule.destination).path;
      if (!Object.hasOwn(entries, target)) return null;
      if (release.redirects.format === PREFIX_SCHEMA && isFragmentPage(await readChrome(release), entries, target)) {
        return null;
      }
    }
    return rule;
  };
}
