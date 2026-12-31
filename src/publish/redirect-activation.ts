import { redirectVersion } from '@foliwake/release-formats/redirect-object';
import type { RedirectRule } from '@foliwake/release-formats/redirects';
import { readReleaseRedirects } from '../redirects/object.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { PublisherSettings } from './publisher-settings.js';
import { type Channel, PREVIEW_PREFIX, type SiteReleaseRecord } from './records.js';

export function reportFallback(intent: PublishIntent, message: string) {
  const report = intent.redirect_report ?? { rows: 0, errors: 0, omitted: 0, notes: 0, examples: [] };
  intent.redirect_report = { ...report, accepted: false, message };
}

export function damagedTable(intent: PublishIntent, error: unknown) {
  const damaged = error instanceof PublishError && error.code === 'PUBLISH_REDIRECTS_INVALID';
  if (!damaged && !(error instanceof StoreError && error.kind === 'integrity')) throw error;
  if (onlyRedirects(intent)) throw error;
  const reason = 'Redirects were left out. The stored table is missing or damaged. Restore it and publish again.';
  reportFallback(intent, reason);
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
  rules: Iterable<RedirectRule>,
) {
  if (!prior?.redirects) return true;

  const prefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
  const old = await readReleaseRedirects(store, prefix, prior).catch(() => null);
  if (!old) return true;
  for (const rule of rules) if (!unchanged(old.rules.get(rule.source), rule)) return true;
  return false;
}

export function activationSteps(store: Store, settings: PublisherSettings) {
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
      const readers = settings.redirects;
      const probe = readers?.supportsFormat ?? (version === 1 ? readers?.delivery : undefined);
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
    if (version === 1) {
      if (!manifest.rows || prior?.redirects?.digest === manifest.digest) return true;
      // Every reader of an already active table supports the exact format, including during emergency rollback.
      if (intent.kind === 'rollback_full' && prior?.redirects?.format === manifest.format) return true;
      if (!settings.redirects?.supportsFormat && !(await needsProbe(store, intent, prior, rules))) return true;
    }
    try {
      await check(intent, version);
      intent.redirect_activation = version;
      return true;
    } catch (error) {
      if (!(error instanceof PublishError) || onlyRedirects(intent) || intent.kind === 'rollback_full') throw error;
      reportFallback(intent, 'Kept the previous redirects. ' + error.message);
      return false;
    }
  }

  // A recovered write has lost the listener check made while composing the release.
  async function requireRedirectDelivery(intent: PublishIntent) {
    if (!intent.redirect_activation || intent.state === 'prepared') return;
    await check(intent, intent.redirect_activation === true ? 1 : intent.redirect_activation);
  }

  return { acceptTable, requireRedirectDelivery, reportKnownIssue };
}

export type AcceptTable = ReturnType<typeof activationSteps>['acceptTable'];
