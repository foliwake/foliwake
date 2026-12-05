// The write of one site entry: validate, then create or update it at the revision the form started from.
// A refusal found while the configuration changed since that revision is reported as a conflict (reload),
// not as problems: the problems may be about the old configuration, already fixed elsewhere (the CLI).
import type { AdminApi } from './api/client';
import type { RawSiteConfig } from './api/types';
import type { SaveOutcome } from './app-context';

export interface SiteWrite {
  siteId: string | null;
  raw: RawSiteConfig;
  /** The revision the form started from (an update expects it). */
  expected: string | null;
  /** The project's current revision (a new site is created at it). */
  projectRevision: string | null;
}

/** Throws the API's errors (outcomeFromError maps them). */
export async function writeSite(api: AdminApi, write: SiteWrite): Promise<SaveOutcome> {
  const { siteId, raw, expected } = write;
  const validation = await api.validate(siteId ? { siteId, site: raw } : { site: raw });
  if (!validation.valid) {
    if (await changedSince(api, expected)) return { kind: 'conflict' };
    return { kind: 'invalid', fields: validation.fields, problems: validation.problems };
  }
  const response = siteId
    ? await api.updateSite(siteId, expected ?? '', raw)
    : await api.createSite(write.projectRevision, raw);
  return { kind: 'saved', response };
}

// The configuration is no longer at `expected` (an unreadable project proves nothing: false).
async function changedSince(api: AdminApi, expected: string | null): Promise<boolean> {
  if (expected === null) return false;
  try {
    return (await api.project()).revision !== expected;
  } catch {
    return false;
  }
}
