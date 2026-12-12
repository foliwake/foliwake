// What a page read consumed (contract §3 v2), as raw-value hashes recorded with the snapshot item
// (PageResult `observed`): Drupal can save WITHOUT a new revision, so the vid alone does not pin the
// title, body, text format or an alt text. The integration binds the Drupal freshness proof (inputs.v 2)
// to these values. Hashes are SHA-256 hex of the raw UTF-8 strings exactly as JSON:API returned them
// (before any cleaning or conversion).
import { createHash } from 'node:crypto';

import { epoch, isImage, type Member } from './members.js';

export type UsedMedia = { fileUuid: string; altRaw: string | null };

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** `<file uuid> <sha256(raw alt) | ->` of one used image. */
const mediaLine = (m: UsedMedia): string => `${m.fileUuid} ${m.altRaw === null ? '-' : sha256Hex(m.altRaw)}`;

/** The media fingerprint: sorted unique "<file uuid> <sha256(raw alt) | ->" lines. */
const mediaFingerprint = (media: UsedMedia[]): string =>
  sha256Hex([...new Set(media.map(mediaLine))].sort().join('\n'));

/** The raw values of a member. */
const rawValues = (m: Member) => ({
  changed: epoch(m.changed),
  title_sha256: sha256Hex(m.rawTitle),
  body_sha256: m.body === null ? null : sha256Hex(m.body.value),
  body_format: m.body === null ? null : m.body.format,
});

/** `observed` of an article page: its raw values and the media it used. */
export const articleObserved = (m: Member, media: UsedMedia[]) => ({
  v: '2',
  ...rawValues(m),
  media: mediaFingerprint(media),
});

/** One member's entry of the list hash. */
function listEntry(m: Member): Array<string | null> {
  const r = rawValues(m);
  const image = isImage(m.image) ? m.image : null;
  const altHash = image && image.altRaw !== null ? sha256Hex(image.altRaw) : null;
  return [m.uuid, r.changed, r.title_sha256, r.body_sha256, r.body_format, image ? image.fileUuid : null, altHash];
}

/** `observed` of a list page: one hash over every member's raw values, in list order. */
export const listObserved = (members: Member[]) => ({
  v: '2',
  members: sha256Hex(JSON.stringify(members.map(listEntry))),
});
