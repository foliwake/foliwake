// What the Frontend screen says about a site release's code:
// the release that made its code live — itself, or the newest one under the content publications on top
// of it (they keep the code and record no commit). Read from the site's store; null when unreadable.
import type { Store } from '../store/types.js';

interface ReleaseRecord {
  code_release?: unknown;
  source_revision?: unknown;
  created_at?: unknown;
  parent?: unknown;
  operation?: { kind?: unknown };
}

export interface ReleaseCode {
  siteRelease: string;
  codeRelease: string | null;
  /** The commit the code came from (`git:<sha>`), from the release that made it live. */
  sourceRevision: string | null;
  /** When that site release was made, and by which kind of operation. */
  createdAt: string | null;
  kind: string | null;
}

const CONTENT_ONLY = new Set(['content_publish', 'unpublish', 'collection_withdraw']);
const SITE_RELEASE = /^sr_[0-9a-f]{32}$/;

async function record(store: Store, id: string): Promise<ReleaseRecord | null> {
  if (!SITE_RELEASE.test(id)) return null;
  const got = await store.get(`site-releases/${id}.json`);
  return got.status === 'ok' ? (JSON.parse(got.body.toString('utf8')) as ReleaseRecord) : null;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export async function releaseCode(store: Store, id: string): Promise<ReleaseCode | null> {
  try {
    const top = await record(store, id);
    if (!top) return null;
    let codeFrom: ReleaseRecord | null = top;
    for (let guard = 0; codeFrom && CONTENT_ONLY.has(String(codeFrom.operation?.kind)) && typeof codeFrom.parent === 'string' && guard < 1000; guard++) codeFrom = await record(store, codeFrom.parent);
    return { siteRelease: id, codeRelease: text(top.code_release), sourceRevision: text(codeFrom?.source_revision), createdAt: text(top.created_at), kind: text(top.operation?.kind) };
  } catch {
    return null;
  }
}
