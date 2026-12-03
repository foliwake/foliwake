// `GET /api/sites/:id/status`: reads fixed keys of the site's
// bucket only — refs/live.json, refs/preview.json, their site-release records
// and the default branch's ref and selection. No listing, no writes, never on
// a timer. A store failure gives `{ available: false, reason }` for that site.
// other branches are not listed (that needs the state database or a
// bucket listing, which §3 does not allow).
import { branchLabel, readBranchRef, readSelection } from '@foliwake/release-formats/branches';
import { assertCredentials, type Site } from '../sites/config.js';
import { siteLinks } from '../sites/urls.js';
import { openStore } from '../store/index.js';
import type { Store } from '../store/types.js';
import { abortableStore, describeFailure } from './checks.js';
import { isObject } from './config-file.js';

interface ReleasePointer {
  release: string;
  codeRelease: string;
  sourceRevision?: string;
  at?: string;
}

async function readJson(store: Store, key: string): Promise<unknown> {
  const got = await store.get(key);
  if (got.status !== 'ok') return null;
  try {
    return JSON.parse(got.body.toString('utf8'));
  } catch {
    return null;
  }
}

async function pointer(store: Store, refKey: string, prefix: string): Promise<ReleasePointer | null> {
  const ref = await readJson(store, refKey);
  if (!isObject(ref) || typeof ref.site_release !== 'string') return null;
  const record = await readJson(store, `${prefix}site-releases/${ref.site_release}.json`);
  const out: ReleasePointer = { release: ref.site_release, codeRelease: isObject(record) && typeof record.code_release === 'string' ? record.code_release : 'unknown' };
  if (isObject(record) && typeof record.source_revision === 'string') out.sourceRevision = record.source_revision;
  if (typeof ref.committed_at === 'string') out.at = ref.committed_at;
  return out;
}

export async function siteStatus(project: { file: string }, site: Site, { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  if (site.missingCredentials.length) return { available: false, reason: `Credential variable(s) ${site.missingCredentials.join(', ')} not set on the server; the bucket was not read.` };
  assertCredentials(project, site); // passes: missingCredentials is empty
  const store = signal ? abortableStore(site.store, signal, timeoutMs) : openStore(site.store);
  try {
    const live = await pointer(store, 'refs/live.json', '');
    const preview = await pointer(store, 'refs/preview.json', 'preview/');
    const label = branchLabel(site.defaultBranch);
    const links = siteLinks(site);
    const head = await readBranchRef(store, label);
    let codeRelease: string | null = null;
    if (head) codeRelease = (await readSelection(store, label, head.ref.selection)).code_release;
    return {
      available: true,
      live,
      preview,
      defaultBranch: site.defaultBranch,
      // The default branch only (labelled “Default branch” in the UI); no bucket listing.
      branchScope: 'default-only',
      branches: [
        {
          branch: site.defaultBranch,
          codeRelease,
          // Review links: an explicit `previewUrl` (its scheme is the
          // transport), or confirmed local mode (a `localhost` host on the loopback HTTP listener). Otherwise
          // the host only — the internal listener port is never appended to a public or CDN host.
          previewUrl: head ? (links.preview.base ? `${links.preview.base}/` : site.previewBaseHost) : null,
          transport: links.preview.base ? (links.preview.base.startsWith('https:') ? 'https' : 'http') : 'unknown',
        },
      ],
    };
  } catch (error) {
    if (signal?.aborted) return { available: false, reason: `The bucket did not answer within ${timeoutMs ?? 'the allowed'} ms; the reads were stopped.` };
    const message = describeFailure(error);
    return { available: false, reason: /NoSuchBucket|missing_bucket|does not exist/.test(message) ? `The bucket ${site.store.bucket} does not exist yet (\`foliwake code prepare\` creates it with release 1).` : message };
  }
}
