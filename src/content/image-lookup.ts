// One image reference of a page, wherever it stands (page-images.ts): a file beside the page or an `art:` key, checked
// (media.ts) and described by the media provider; or an item of the media catalog (page-assets.ts), resolved and
// described by the build's `PageAssets`, and recorded as a use of the page. Every place that takes an image asks here.
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

import type { DescribedImage, MediaDescription } from '../media/index.js';
import type { FolderNames } from '../shared/folder-names.js';
import type { MarkdownAlt } from './image-alt.js';
import { IMAGE_FIXES, checkImageReference } from './media.js';
import {
  type AssetNote,
  type AssetPlace,
  type AssetStep,
  type ShownAsset,
  isAssetReference,
  placeKey,
} from './page-assets.js';
import type { PageResult } from './page.js';
import type { Report } from './page-walk.js';

/** What looking up the images of a page needs. */
export interface ImageLookupFacts extends AssetStep {
  contentRoot: string;
  absoluteFile: string;
  report: Report;
  describeMedia: (mediaSource: string) => Promise<MediaDescription>;
  describeAsset: (asset: ShownAsset, place: AssetPlace) => Promise<MediaDescription>;
  /** The page result so far: its `country` field picks the variant of an art key, its language an item's alt text. */
  result: Pick<PageResult, 'fields' | 'id' | 'lang' | 'source'>;
  /** The folder whose `_art/` the page's art keys resolve in (art-keys.ts artRootOf); absent: `contentRoot`. */
  artRoot?: string | undefined;
  /** The folders this build has listed already (local-path.ts findExactFile). */
  names?: FolderNames | undefined;
}

/** Where a reference stands: its position, and its occurrence id when it is not an image in Markdown. */
export interface ReferencePlace {
  at: SourcePosition;
  occ?: string;
}

export interface FoundImage {
  ok: true;
  description: DescribedImage;
  /** Not the picture itself: a placeholder for one that nobody could check, or a draft of a working folder. */
  isStandIn: boolean;
  /** The alt text of this use: what the author wrote, else the item's own, which the page then took. */
  altFor(written: MarkdownAlt): MarkdownAlt;
}

export interface ImageProblem {
  ok: false;
  code: string;
  message: string;
  fix: string | null;
}

/** The page's country for art keys (its `country` field, mapped or in front matter), or null. */
function countryOf({ result }: ImageLookupFacts): string | null {
  const country = result.fields?.country;
  return typeof country === 'string' ? country : null;
}

const refusedDescription = ({ code, message }: { code: string; message: string }): ImageProblem => ({
  ok: false,
  code,
  message,
  fix: IMAGE_FIXES[code] ?? null,
});

async function fileImage(facts: ImageLookupFacts, reference: string): Promise<FoundImage | ImageProblem> {
  const { contentRoot, absoluteFile, artRoot, names } = facts;
  const input = { contentRoot, sourceFile: absoluteFile, reference, country: countryOf(facts), artRoot, names };
  const checked = await checkImageReference(input);
  if (!checked.ok) return checked;
  const description = await facts.describeMedia(checked.source);
  if (!description.ok) return refusedDescription(description);
  return { ok: true, description, isStandIn: false, altFor: (written) => written };
}

/** Says a remark once a page, at the first reference it is about. */
export function noteOnce(
  { report, assetNotes }: Pick<ImageLookupFacts, 'report' | 'assetNotes'>,
  note: AssetNote,
  { at, asset }: { at: SourcePosition; asset: string },
): void {
  if (assetNotes.has(note.message)) return;
  assetNotes.add(note.message);
  report('CONTENT_ASSET_UNCHECKED', at, note.message, note.fix, { asset });
}

const NO_ALT_FIX =
  'Give the picture a description in the media catalog, for every page that shows it, or describe it here: ' +
  '`![what the image shows](asset:…)`. If it is only decorative, put a space between the brackets: `![ ](asset:…)`.';

/**
 * The item's alt text where the author wrote none; `took` is told when the page takes it. Undefined: nobody knows the
 * item's alt text here, and its absence is not the author's to fix yet.
 */
function itemAlt(alt: string | null | undefined, took: (alt: string) => void = () => {}) {
  return (written: MarkdownAlt): MarkdownAlt => {
    if (!written.missing) return written;
    if (alt === undefined) return { text: written.text, missing: false };
    if (alt === null || alt.trim() === '') return { ...written, fix: NO_ALT_FIX };
    took(alt);
    return { text: alt, missing: false };
  };
}

async function assetImage(
  facts: ImageLookupFacts,
  reference: string,
  { at, occ }: ReferencePlace,
): Promise<FoundImage | ImageProblem> {
  const occurrence = occ ?? facts.occurrences.images.get(placeKey(at));
  if (occurrence === undefined) throw new Error(`Generator bug: the image at ${placeKey(at)} has no occurrence`);
  const { source, id, lang } = facts.result;
  const place: AssetPlace = { reference: reference.trim(), occ: occurrence, use: 'image', source, pageId: id };
  const asset = await facts.assets.resolve(place);
  // The caller reports what is returned; a description that fails to be made ends the whole build.
  if (asset.kind !== 'unchecked') facts.assets.checked?.(place);
  if (asset.kind === 'problem') return { ok: false, code: asset.code, message: asset.message, fix: asset.fix };
  if (asset.kind === 'unchecked') noteOnce(facts, asset.note, { at, asset: place.reference });
  const description = await facts.describeAsset(asset, place);
  if (!description.ok) return refusedDescription(description);
  if (asset.kind === 'unchecked') return { ok: true, description, isStandIn: true, altFor: itemAlt(undefined) };
  const alt = asset.alt(lang ?? SHELL_LANG);
  if (asset.kind === 'draft') return { ok: true, description, isStandIn: true, altFor: itemAlt(alt) };
  const use = facts.assetUses.add(place, at, asset);
  return { ok: true, description, isStandIn: false, altFor: itemAlt(alt, (text) => (use.took.alt = text)) };
}

/** The picture an image reference names, or the problem to report at it. */
export function lookUpImage(
  facts: ImageLookupFacts,
  reference: string,
  place: ReferencePlace,
): Promise<FoundImage | ImageProblem> {
  return isAssetReference(reference) ? assetImage(facts, reference, place) : fileImage(facts, reference);
}
