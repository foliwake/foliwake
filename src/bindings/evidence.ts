// Preview evidence (structured-content.md §6.5): each time a preview prepares a page with a binding, it records, per
// bound name, the version and the digest of the compiling code's mapping under which the uses were validated, also
// when an old binding is kept. One private record per preview site release holds every bound page of that release:
// a page prepared by the release gets the evidence of now, a page kept from the earlier preview keeps the evidence it
// had there. The evidence is in no version ID and no entry digest. Reviewed publication checks against it.
import { isDeepStrictEqual } from 'node:util';

import type { Store } from '../store/types.js';
import { type BindingDomain, bindingsOf, type DomainVersions } from './records.js';
import { evidenceKey, putBindingRecord, readJsonObject } from './store.js';

export const EVIDENCE_SCHEMA = 'binding-evidence/1';

/**
 * What one bound name was validated under, per domain: always the version bound; for entities also the digest of
 * the compiling code's mapping. The asset domain adds what its review needs with the catalog.
 */
export interface DomainEvidence {
  entities: { version: DomainVersions['entities']; mapping: string };
  assets: { version: DomainVersions['assets'] };
}

/** A page's evidence: per domain, per bound name. */
export type PageEvidence = { [D in BindingDomain]?: Record<string, DomainEvidence[D]> };

export interface EvidenceRecord {
  schema: typeof EVIDENCE_SCHEMA;
  site_release: string;
  pages: Record<string, PageEvidence>;
}

/** An entry of the preview release, as far as evidence needs it. */
interface BoundEntry {
  page_id: string;
  metadata: object;
}

/** The evidence of a preview site release by page; {} when it has none. */
export async function readEvidence(
  store: Pick<Store, 'get'>,
  siteRelease: string,
): Promise<Record<string, PageEvidence>> {
  const record = (await readJsonObject(store, evidenceKey(siteRelease))) as EvidenceRecord | null;
  if (record === null) return {};
  if (record.schema !== EVIDENCE_SCHEMA || record.site_release !== siteRelease) {
    throw new Error(`${evidenceKey(siteRelease)} is not the evidence of ${siteRelease}`);
  }
  return record.pages;
}

/** True when the evidence names exactly the versions the entry is bound to, in every domain. */
function fits(entry: BoundEntry, evidence: PageEvidence | undefined): evidence is PageEvidence {
  if (evidence === undefined) return false;
  const bindings = bindingsOf(entry.metadata);
  const domains = Object.keys(bindings) as BindingDomain[];
  if (domains.length !== Object.keys(evidence).length) return false;
  return domains.every((domain) => {
    const versions: Record<string, unknown> = bindings[domain]!.versions;
    const named: Record<string, { version: unknown }> = evidence[domain] ?? {};
    const names = Object.keys(versions);
    const same = (name: string) =>
      Object.hasOwn(named, name) && isDeepStrictEqual(named[name]!.version, versions[name]);
    return names.length === Object.keys(named).length && names.every(same);
  });
}

/**
 * The evidence of a preview release: for each bound entry, the evidence of its preparation in this operation, else
 * the one it had in the base preview. An entry without fitting evidence has none (publication refuses it).
 */
export function releaseEvidence(
  entries: Iterable<BoundEntry>,
  prepared: ReadonlyMap<string, PageEvidence>,
  base: Readonly<Record<string, PageEvidence>>,
): Record<string, PageEvidence> {
  const pages: Record<string, PageEvidence> = {};
  for (const entry of entries) {
    if (Object.keys(bindingsOf(entry.metadata)).length === 0) continue;
    const own = prepared.get(entry.page_id);
    const kept = Object.hasOwn(base, entry.page_id) ? base[entry.page_id] : undefined;
    const evidence = fits(entry, own) ? own : fits(entry, kept) ? kept : undefined;
    if (evidence !== undefined) pages[entry.page_id] = evidence;
  }
  return pages;
}

/** Writes the evidence of a preview site release; nothing when no page of it has any. */
export async function writeEvidence(store: Store, siteRelease: string, pages: Record<string, PageEvidence>) {
  if (Object.keys(pages).length === 0) return;
  const record: EvidenceRecord = { schema: EVIDENCE_SCHEMA, site_release: siteRelease, pages };
  await putBindingRecord(store, evidenceKey(siteRelease), record);
}
