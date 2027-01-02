// The run-time checks of a publisher request's fields (CLI and JS callers send unchecked values).
import { isCodeReleaseId } from './code.js';
import type { ExpectedVersion, PublishIntent, SourceInput } from './db.js';
import { PublishError } from './errors.js';
import { isSiteReleaseId } from './publisher-types.js';
import type { SiteReleaseId } from './records.js';

// Every element a non-empty string (checkPages: also `.length > 0`).
export const isPageIdList = (value: unknown): value is string[] => Array.isArray(value) && value.every((p: unknown) => typeof p === 'string' && p !== '');

const isRecordObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// Validated `inputs` of a request (null: not given).
export function checkInputs(value: unknown): Record<string, SourceInput> | null {
  if (value === undefined || value === null) return null;
  if (!isRecordObject(value)) throw new PublishError('PUBLISH_BAD_REQUEST', '`inputs` must be an object of source ID → selected snapshot.');
  const out: Record<string, SourceInput> = {};
  for (const [source, input] of Object.entries(value)) {
    if (!isRecordObject(input) || typeof input.snapshot !== 'string' || typeof input.sequence !== 'number' || typeof input.selected_at !== 'string' || (input.revision !== null && typeof input.revision !== 'string')) {
      throw new PublishError('PUBLISH_BAD_REQUEST', `\`inputs.${source}\` must be { snapshot, sequence, revision, selected_at }.`);
    }
    out[source] = { snapshot: input.snapshot, sequence: input.sequence, revision: input.revision, selected_at: input.selected_at };
  }
  return out;
}

// Validated `expect` of a publish request (null: not given).
export function checkExpect(value: unknown): ExpectedVersion | null {
  if (value === undefined || value === null) return null;
  if (!isRecordObject(value) || !isSiteReleaseId(value.preview)) {
    throw new PublishError('PUBLISH_BAD_REQUEST', '`expect.preview` must be the reviewed preview release ID (sr_<32 hex>), as `preview` and `site status` print it.');
  }
  const out: ExpectedVersion = { preview: value.preview };
  if (value.code !== undefined) {
    if (!isCodeReleaseId(value.code)) {
      throw new PublishError('PUBLISH_BAD_REQUEST', '`expect.code` must be the code release a branch host showed (cd_<hex>), as its X-Publish-Expect names it.');
    }
    out.code = value.code;
  }
  if (value.sources !== undefined && value.sources !== null) {
    if (!isRecordObject(value.sources) || !Object.values(value.sources).every((v) => v === null || typeof v === 'string')) {
      throw new PublishError('PUBLISH_BAD_REQUEST', '`expect.sources` must map source IDs to snapshot IDs (or null).');
    }
    out.sources = value.sources as Record<string, string | null>;
  }
  return out;
}

// The live release the caller saw (RollbackRequest.expectLive): another one refuses the change (PUBLISH_SUPERSEDED).
export function refuseOtherLive(intent: PublishIntent, expectLive: unknown, live: { srId: SiteReleaseId }): void {
  if (expectLive === undefined || expectLive === null) return;
  if (!isSiteReleaseId(expectLive)) throw new PublishError('PUBLISH_BAD_REQUEST', '`expectLive` must be a site release ID (sr_<32 hex>).');
  intent.expect_live = expectLive;
  if (live.srId !== expectLive) throw new PublishError('PUBLISH_SUPERSEDED', `Live is ${live.srId}, not ${expectLive} as expected: it changed since you looked. Live is unchanged.`);
}

/** The collections a request names, each once; none when it has no such field. */
export function checkCollections(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (isPageIdList(value)) return [...new Set(value)];
  throw new PublishError('PUBLISH_BAD_REQUEST', '`collections` must be an array of collection names.');
}
