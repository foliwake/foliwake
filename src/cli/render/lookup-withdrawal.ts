// What `collection withdraw` prints: the versions it would change, its question, and what became of it.
import type { CacheRefresh } from '../../operations/content-operation.js';
import type { PlannedVersion, WithdrawalPlan } from '../../operations/lookup-withdrawal.js';
import { refreshPendingMessage } from '../../operations/refresh-message.js';
import type { PublishResult } from '../../publish/index.js';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function versionLine({ version, liveFrom, withdrawnAt, records, isCurrent }: PlannedVersion): string {
  const facts = [
    `live from ${liveFrom}`,
    records === null ? 'records not known' : plural(records, 'record'),
    ...(isCurrent ? ['current'] : []),
    ...(withdrawnAt === null ? [] : [`withdrawn ${withdrawnAt}`]),
  ];
  return `  ${version}: ${facts.join(', ')}`;
}

export function planLines({ collection, target, versions }: WithdrawalPlan, undo: boolean): string[] {
  const which = undo ? 'withdrawn' : 'answered';
  if (versions.length === 0) return [`${collection}: none of these versions is ${which}.`];
  return [
    `${collection}, ${target}.json: ${plural(versions.length, `${which} version`)}`,
    ...versions.map(versionLine),
  ];
}

export function withdrawalQuestion({ collection, versions }: WithdrawalPlan, undo: boolean): string {
  const what = `${plural(versions.length, 'version')} of ${collection}`;
  if (undo) return `Answer ${what} on live again?`;
  const current = versions.some((version) => version.isCurrent);
  const after = current ? ' The current one is among them: nothing is current until the next publication.' : '';
  return `Withdraw ${what} from live? Apps get 410 for them from now on.${after}`;
}

export function resultLines(result: PublishResult, refresh: CacheRefresh | null, undo: boolean): string[] {
  const { state, code, message, generation, siteRelease } = result;
  if (state === 'noop') return [`Nothing to do: ${message ?? 'live is as asked already.'}`];
  if (state !== 'committed' && state !== 'done')
    return [`Live is unchanged: ${message ?? state}${code ? ` [${code}]` : ''}`];
  const lines = [`${undo ? 'Answered again' : 'Withdrawn'} → release ${generation} (${siteRelease})`];
  if (message) lines.push(`Note: ${message}`);
  if (refresh?.state !== 'pending') return lines;
  const release = { generation: generation ?? null, siteRelease: siteRelease ?? null, reason: refresh.reason };
  return [...lines, refreshPendingMessage('withdraw', release)];
}
