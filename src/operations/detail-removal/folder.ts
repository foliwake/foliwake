// What the state folder says beside its database: whose it is, and whether a storage reset of the site has ended.
import { statSync } from 'node:fs';

import { type StateBindingRecord, readStateBinding } from '../../sites/binding-records.js';
import type { Site } from '../../sites/config.js';
import { resetMarkerPath } from '../../sites/unfinished-reset.js';
import { type Blocker, type OperationFact, shown } from './rule.js';
import { missingEvidence } from './state-tables.js';

export const unreadable = (detail: string): Blocker => ({ reason: 'unreadable', operation: null, detail });

export const doesExist = (file: string): boolean => statSync(file, { throwIfNoEntry: false }) !== undefined;

const codeOf = (error: unknown): string => String((error as { code?: unknown }).code ?? 'unknown error');

interface Binding {
  record: StateBindingRecord | null;
  blockers: Blocker[];
}

/** The record of the site that the state folder belongs to, and whether it is this one. */
async function readBinding({ id, stateDir, storageTarget }: Site): Promise<Binding> {
  try {
    const record = await readStateBinding(stateDir);
    if (record === null || (record.site === id && record.storage_target === storageTarget)) {
      return { record, blockers: [] };
    }
    const owner = `the site ${shown(record.site)} with the storage ${shown(record.storage_target)}`;
    const detail = `the state folder belongs to ${owner}`;
    return { record, blockers: [{ reason: 'other-site', operation: null, detail }] };
  } catch (error) {
    const detail = `the record of the site that the state folder belongs to cannot be read (${codeOf(error)})`;
    return { record: null, blockers: [unreadable(detail)] };
  }
}

/** A state folder without a record is the site's until something was published from it. */
function unboundBlockers({ storageTarget }: Site, binding: Binding, facts: readonly OperationFact[]): Blocker[] {
  const isExplained = binding.record !== null || binding.blockers.length > 0 || storageTarget === null;
  if (isExplained || !facts.some(({ table }) => table === 'operations')) return [];
  return [missingEvidence('the state folder has publications, but no record of the site it belongs to')];
}

/**
 * A storage reset keeps its progress record until its last step. Its operation can have failed meanwhile: only the
 * reset, run again, ends it.
 */
function resetBlockers({ stateDir }: Site): Blocker[] {
  try {
    if (!doesExist(resetMarkerPath(stateDir))) return [];
    const detail = 'a storage reset of the site has not ended; if it does not run any more, run the reset again';
    return [{ reason: 'unfinished', operation: null, detail }];
  } catch (error) {
    return [unreadable(`whether a storage reset is unfinished cannot be read (${codeOf(error)})`)];
  }
}

export interface StateFolder {
  /** An adopted installation's older publications carry the name that the site had before. */
  mayHaveOtherNames: boolean;
  /** Why nothing may be removed, given what the database has. */
  blockersWith(facts: readonly OperationFact[]): Blocker[];
}

export async function readStateFolder(site: Site): Promise<StateFolder> {
  const binding = await readBinding(site);
  const ofReset = resetBlockers(site);
  return {
    mayHaveOtherNames: binding.record?.adopted !== false,
    blockersWith: (facts) => [...binding.blockers, ...unboundBlockers(site, binding, facts), ...ofReset],
  };
}
