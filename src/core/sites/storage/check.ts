// `sites.checkStorage`: "Check now" of the site's own storage. The same steps as a target check (without
// "empty"): key variables, reach, list, write, read back, conditional writes and delete of its own test
// files under `_probe/`. Then the objects are counted; count and check are kept for the summary.
import type { ProbeReport } from '../../../operations/storage-move/target-check.js';
import { probeStorage } from '../../../operations/storage-move/target-check.js';
import { recordStorageCheck, recordStorageUsage, type StorageUsage } from '../../../operations/storage-move/ledger.js';
import type { CoreContext } from '../../trpc.js';
import { diagnosticOf } from '../../../operations/storage-move/provider-answer.js';
import { requireOwner } from '../reset-storage.js';
import { countUsage, keyNamesOf, kindOf, probeSubjectOf, siteWithStorage, type SiteWithStorage } from './place.js';
import type { CheckStorageResult } from './schemas.js';

const passed = (report: ProbeReport, ids: readonly string[]): boolean =>
  ids.every((id) => report.steps.find((step) => step.id === id)?.ok === true);

async function countIfListed(
  site: SiteWithStorage,
  report: ProbeReport,
  log: (line: string) => void,
): Promise<StorageUsage | null> {
  if (!passed(report, ['list'])) return null;
  try {
    return await countUsage(site);
  } catch (error) {
    log(diagnosticOf('count', error));
    return null;
  }
}

export async function checkStorage(ctx: CoreContext, siteId: string): Promise<CheckStorageResult> {
  const { runtime } = ctx;
  const access = await requireOwner(ctx, siteId, 'site.move-storage');
  const site = await siteWithStorage(runtime, access.id);
  const subject = probeSubjectOf(site.id, site, await keyNamesOf(runtime, site.id));
  const report = await probeStorage(subject, { mode: 'current' });
  const log = (line: string): void => runtime.logDetail(`storage check of ${site.id}: ${line}`);
  for (const line of report.detail) log(line);
  const usage = await countIfListed(site, report, log);
  const checkedAt = new Date().toISOString();
  if (usage) await recordStorageUsage(site.dbPath, site.id, usage);
  const read = passed(report, ['reach', 'list', 'read']);
  const write = passed(report, ['write', 'conditional', 'delete']);
  await recordStorageCheck(site.dbPath, site.id, { at: checkedAt, read, write, by: 'manual' });
  const leftover = report.leftover.length > 0 ? { leftover: report.leftover } : {};
  return { ok: report.ok, kind: kindOf(site), steps: report.steps, ...leftover, usage, checkedAt };
}
