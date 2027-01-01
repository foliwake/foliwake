import { verifiedCodeSettings } from '@foliwake/release-formats/site-settings';
import type { IntentTarget, PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { PublisherCore } from './publisher-core.js';
import { type Channel, type CodeReleaseId, codeReleaseKey, PREVIEW_PREFIX, siteReleaseKey } from './records.js';

export type SettingsDelivery = (channel: Channel, required: number) => Promise<string | null>;

/** Only a positive answer from the whole installation permits a higher level. */
export async function settingsRefusal(delivery: SettingsDelivery | undefined, channel: Channel, required: number) {
  if (required === 1) return null;
  const missing = 'No listener answered. Check FOLIWAKE_REDIRECT_ORIGINS and run through the server.';
  const reason = delivery ? await delivery(channel, required).catch(() => missing) : missing;
  if (reason === null) return null;
  return `The ${channel} settings need reader level ${required}. ${reason || missing}`;
}

async function previewLevel(core: PublisherCore, code: CodeReleaseId) {
  const record = await core.readStoredRecord(codeReleaseKey(code));
  return verifiedCodeSettings(code, record, (why) => new PublishError('CODE_RELEASE_INVALID', why)).minReader;
}

export async function requireSettings(
  core: PublisherCore,
  delivery: SettingsDelivery | undefined,
  intent: PublishIntent,
  target: IntentTarget,
  liveLevel: number | undefined,
) {
  const channel = intent.channel;
  if (!channel || (channel === 'live' && liveLevel === undefined)) return;
  const code = target.code_release;
  if (channel === 'preview' && target.level_one_preview === code) return;
  const level = liveLevel ?? (await previewLevel(core, code));
  if (level === 1) {
    if (channel === 'preview') target.level_one_preview = code;
    return;
  }
  const base = intent.base;
  if (base?.site_release) {
    const prefix = channel === 'preview' ? PREVIEW_PREFIX : '';
    const previous =
      base.code_release ??
      (await core.readRecord('site-release', siteReleaseKey(base.site_release, prefix))).code_release;
    if (previous === code) return;
  }
  const refusal = await settingsRefusal(delivery, channel, level);
  if (refusal) throw new PublishError('CODE_SETTINGS_UNSUPPORTED', refusal);
}
