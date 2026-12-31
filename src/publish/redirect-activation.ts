import { redirectVersion } from '@foliwake/release-formats/redirect-object';
import type { RedirectRule } from '@foliwake/release-formats/redirects';
import { readReleaseRedirects, REDIRECT_REPAIR } from '../redirects/object.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublisherSettings } from './publisher-settings.js';
import { type Channel, PREVIEW_PREFIX, siteReleaseKey, type SiteReleaseRecord } from './records.js';

export function reportFallback(intent: PublishIntent, message: string) {
  const report = intent.redirect_report ?? { rows: 0, errors: 0, omitted: 0, notes: 0, examples: [] };
  intent.redirect_report = { ...report, accepted: false, message };
}

export function damagedTable(intent: PublishIntent, error: unknown) {
  const damaged = error instanceof PublishError && error.code === 'PUBLISH_REDIRECTS_INVALID';
  if (!damaged && !(error instanceof StoreError && error.kind === 'integrity')) throw error;
  if (onlyRedirects(intent)) throw error;
  const reason = 'All redirects were left out. The stored redirect table is missing or damaged. ';
  reportFallback(intent, reason + REDIRECT_REPAIR);
  intent.redirect_report!.errors++;
  delete intent.redirect_activation;
}

export function onlyRedirects(intent: PublishIntent) {
  return intent.kind === 'content_publish' && !intent.pages.length;
}

// Losing an explicit slash sibling can also change exactOnly. Compare the remaining rows themselves,
// independent of their line numbers and which aliases they now answer.
function unchanged(old: RedirectRule | undefined, next: RedirectRule) {
  return old?.destination === next.destination && old?.status === next.status;
}

type Manifest = NonNullable<SiteReleaseRecord['redirects']>;

async function needsProbe(
  store: Store,
  intent: PublishIntent,
  prior: SiteReleaseRecord | null,
  manifest: Manifest,
  rules: Iterable<RedirectRule>,
) {
  if (!manifest.rows) return false;
  const active = prior?.redirects;
  if (!active || redirectVersion(manifest.format) > redirectVersion(active.format)) return true;
  // A full rollback restores previously accepted answers within the channel's current reader capability.
  if (intent.kind === 'rollback_full' || active.digest === manifest.digest) return false;
  const prefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
  const old = await readReleaseRedirects(store, prefix, prior).catch(() => null);
  if (!old) return true;
  for (const rule of rules) if (!unchanged(old.rules.get(rule.source), rule)) return true;
  return false;
}

export function activationSteps({ store, readRecord }: PublisherCore, settings: PublisherSettings) {
  const lastFailure = new Map<Channel, string>();
  function reportKnownIssue(intent: PublishIntent, release: SiteReleaseRecord) {
    if (!intent.channel || !release.redirects?.rows || intent.redirect_report?.message) return;
    const warning = settings.redirects?.warning?.(intent.channel) ?? lastFailure.get(intent.channel);
    if (!warning) return;
    const rows = release.redirects.rows;
    const report = intent.redirect_report ?? { accepted: true, rows, errors: 0, omitted: 0, notes: 0, examples: [] };
    intent.redirect_report = { ...report, message: warning };
  }

  async function check(intent: PublishIntent, version: number) {
    let why = 'Confirm redirect support on every origin before activation.';
    const explain = (text: string) => {
      why = text;
    };
    try {
      const probe = settings.redirects?.supportsFormat;
      if (intent.channel && (await probe?.(intent.channel, explain, version))) {
        lastFailure.delete(intent.channel);
        return;
      }
    } catch {
      // Do not expose listener errors, which can contain private addresses.
    }
    if (intent.channel) lastFailure.set(intent.channel, 'The last redirect check failed. ' + why);
    throw new PublishError('PUBLISH_REDIRECTS_UNSUPPORTED', why);
  }

  async function acceptTable(
    intent: PublishIntent,
    prior: SiteReleaseRecord | null,
    manifest: Manifest,
    rules: Iterable<RedirectRule>,
  ) {
    const version = redirectVersion(manifest.format);
    try {
      if (await needsProbe(store, intent, prior, manifest, rules)) await check(intent, version);
      // Even a retained object must still be intact if recovery has to resend the write.
      intent.redirect_activation = version;
      return true;
    } catch (error) {
      if (!(error instanceof PublishError) || onlyRedirects(intent) || intent.kind === 'rollback_full') throw error;
      reportFallback(intent, 'Kept the previous redirects. ' + error.message);
      return false;
    }
  }

  // Verify the prepared bytes and compare with their actual parent, including for older boolean intents.
  async function requireRedirectDelivery(intent: PublishIntent) {
    if (!intent.redirect_activation || intent.state === 'prepared') return;
    const prefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
    const target = required(intent.target, 'target', intent);
    const release = await readRecord('site-release', siteReleaseKey(target.site_release, prefix));
    const table = await readReleaseRedirects(store, prefix, release);
    if (!table) throw new PublishError('PUBLISH_REDIRECTS_INVALID', 'The prepared release lost its redirect table.');
    const prior = release.parent ? await readRecord('site-release', siteReleaseKey(release.parent, prefix)) : null;
    if (await needsProbe(store, intent, prior, table.manifest, table.rules.values())) {
      await check(intent, redirectVersion(table.manifest.format));
    }
  }

  return { acceptTable, requireRedirectDelivery, reportKnownIssue };
}

export type AcceptTable = ReturnType<typeof activationSteps>['acceptTable'];
