// What the viewer says of the picture it shows: how much of the original the copy is, and the state for a screen reader.
import { DETAIL_SIDE } from '../../../api/media-files';
import type { SizedVersion } from '../../../api/media-types';
import { type Size, longSide } from './view-math';

const pixels = ({ width, height }: Size): string => `${width} × ${height}`;

/** The size of the original; null when the storage has no record of it. */
export function originalSize({ width, height }: SizedVersion): Size | null {
  return width === null || height === null ? null : { width, height };
}

/** What the viewer draws: an SVG itself, of any other picture a copy. */
export const shownAs = ({ ext }: SizedVersion): string =>
  ext === 'svg' ? 'shown as it is' : 'shown as a compressed copy';

/** Whether the copy has fewer pixels than the original. One whose size nobody knows may have, at the largest copy. */
export function isReduced(version: SizedVersion, copy: Size): boolean {
  if (version.ext === 'svg') return false;
  const original = originalSize(version);
  return original === null ? longSide(copy) >= DETAIL_SIDE : longSide(original) > longSide(copy);
}

/** Said beside a picture that is not the original pixel for pixel. */
export function reducedText(version: SizedVersion, copy: Size): string | null {
  if (!isReduced(version, copy)) return null;
  const original = originalSize(version);
  const of = original === null ? 'the original may be larger' : `the original has ${pixels(original)}`;
  return `Version ${version.n} is shown reduced to ${pixels(copy)}; ${of}. Download it to judge the finest lines.`;
}

interface Spoken {
  title: string;
  versions: readonly number[];
  percent: number | null;
  isFit: boolean;
  /** A picture in the window, or its versions, could not be read. */
  hasFailed: boolean;
  place: number | null;
  total: number;
}

/** What a screen reader is told when the picture, its version or its zoom changed. */
export function spokenState({ title, versions, percent, isFit, hasFailed, place, total }: Spoken): string {
  const shown = versions.length === 1 ? `version ${versions[0]}` : `versions ${versions.join(' and ')} compared`;
  const where = place === null ? [] : [`picture ${place} of ${total}`];
  const loading = hasFailed ? [] : ['loading'];
  const zoom = percent === null ? loading : [`${isFit ? 'fits the window, ' : ''}zoom ${percent}%`];
  const failed = hasFailed ? ['could not be loaded'] : [];
  return [title, ...where, shown, ...zoom, ...failed].join(', ');
}
