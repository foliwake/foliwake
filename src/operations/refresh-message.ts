// The message of a committed operation whose cache refresh is not finished
// (CLI output, dashboard job message). Text is part of the observable behaviour.
import type { Channel } from '../publish/records.js';
import { BRAND } from '@foliwake/release-formats/brand';

/** Operations that commit a ref, by what they change. */
export type CommittedOperation = 'publish' | 'unpublish' | 'withdraw' | 'rollback' | 'init' | 'preview' | 'migrate';

const COMMITTED_HEADLINE: Record<CommittedOperation, string> = {
  publish: 'Release published',
  unpublish: 'Pages unpublished',
  withdraw: 'Withdrawn versions changed',
  rollback: 'Earlier release published again (rollback)',
  init: 'Site created',
  migrate: 'Site migrated',
  preview: 'Preview updated',
};

/**
 * Review 2: the message when a committed operation's cache refresh is not
 * finished. It says what the operation changed — live (refs/live.json) or
 * only the preview (refs/preview.json) — and never more.
 */
export function refreshPendingMessage(operation: CommittedOperation, { channel = operation === 'preview' ? 'preview' : 'live', generation, siteRelease, reason }: { channel?: Channel; generation?: number | null; siteRelease?: string | null; reason: string | null }): string {
  const release = siteRelease ? `${generation !== undefined && generation !== null ? `release ${generation}, ` : ''}${siteRelease}` : null;
  const why = `Reason: ${reason ?? 'not finished yet'}.`;
  if (channel === 'preview') {
    return `${COMMITTED_HEADLINE[operation]}${release ? ` (refs/preview.json → ${release})` : ''}; the cache refresh for preview is pending. ${why} Run \`${BRAND.command} operation recover --wait\` to finish it.`;
  }
  return `${COMMITTED_HEADLINE[operation]}${release ? ` (${release})` : ''}; CDN cache refresh is pending; visitors may still see the previous version. ${why} Run \`${BRAND.command} operation recover --wait\` to finish it.`;
}
