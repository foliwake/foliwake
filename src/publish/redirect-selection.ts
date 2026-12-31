import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { PagesRequest } from './publisher-requests.js';
import { readReleaseRedirects, REDIRECT_REPAIR } from '../redirects/object.js';
import { occupiedRows } from './redirect-occupied.js';
import {
  type KeyPrefix,
  type SiteReleaseRecord,
  PREVIEW_PREFIX,
  type SiteReleaseId,
  siteReleaseKey,
} from './records.js';
import { damagedTable, onlyRedirects, reportFallback } from './redirect-activation.js';
import { recordedOmissions, reviewedBase, reviewKey } from './redirect-review.js';

export function selectionSteps({ readRecord, db }: PublisherCore) {
  async function select(intent: PublishIntent, live: LiveState, request: PagesRequest) {
    const acceptOmissions = request.acceptRedirectOmissions === true;
    const token = request.redirectReview;
    if (!intent.expect)
      throw new PublishError('PUBLISH_BAD_REQUEST', 'Name the reviewed preview to publish redirects.');
    const id = intent.expect.preview as SiteReleaseId;
    const sr = await readRecord('site-release', siteReleaseKey(id, PREVIEW_PREFIX));
    const reviewed = db.committedPreview(id);
    if (reviewed?.redirect_report) {
      intent.redirect_report = reviewed.redirect_report;
      if (!reviewed.redirect_report.accepted && intent.pages.length) {
        reportFallback(intent, reviewed.redirect_report.message ?? 'Kept live redirects. Correct the rejected table.');
        return;
      }
    }
    const { base, report, evidence } = reviewedBase(reviewed, sr, live.sr);
    const changed = sr.redirects?.digest !== live.sr.redirects?.digest;
    const digest = intent.kind === 'unpublish' && evidence.redirect_occupied_digest;
    if (!digest && report.omitted && !acceptOmissions && (changed || token)) {
      throw new PublishError('PUBLISH_BAD_REQUEST', 'Review the omitted redirect rows and confirm their omission.');
    }
    const choice = {
      site: intent.site,
      live: live.srId,
      preview: id,
      pages: intent.pages,
      unpublish: intent.kind === 'unpublish',
    };
    const proof = token ? { key: reviewKey(choice, sr, evidence, recordedOmissions(db, evidence)), token } : undefined;
    intent.redirect_selection = { base, manifest: sr.redirects ?? null, acceptOmissions };
    if (proof) intent.redirect_selection.proof = proof;
    if (digest) intent.redirect_selection.occupied = { digest, changed };
  }

  async function selectRedirects(...args: Parameters<typeof select>) {
    const [intent] = args;
    try {
      await select(...args);
    } catch (error) {
      if (!(error instanceof PublishError) || onlyRedirects(intent)) throw error;
      reportFallback(intent, 'Kept live redirects. ' + error.message);
    }
  }
  return { selectRedirects };
}

export async function selectedTable(
  { store, db }: PublisherCore,
  intent: PublishIntent,
  live: LiveState,
  prefix: KeyPrefix,
  source: Pick<SiteReleaseRecord, 'redirects'>,
) {
  try {
    const previous = await readReleaseRedirects(store, prefix, source);
    const waiting = occupiedRows(db, intent.redirect_selection?.occupied?.digest);
    return { previous, waiting };
  } catch (error) {
    if (!prefix || onlyRedirects(intent)) throw error;
    if (error instanceof PublishError && error.code === 'PUBLISH_REDIRECTS_UNSUPPORTED') {
      reportFallback(intent, 'Kept live redirects. ' + error.message);
    } else {
      if (!live.sr.redirects) throw error;
      damagedTable(intent, error);
      const reason = 'Kept live redirects. The reviewed redirect table is missing or damaged. ';
      reportFallback(intent, reason + REDIRECT_REPAIR);
    }
    delete intent.redirect_selection;
    return null;
  }
}
