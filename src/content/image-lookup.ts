// One image reference of a page, wherever it stands (page-images.ts): a file beside the page or an `art:` key, checked
// (media.ts) and described by the media provider; or an item of the media catalog (page-assets.ts), resolved and
// described by the build's `PageAssets`, and recorded as a use of the page. Every place that takes an image asks here.
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

import type { DescribedImage, MediaDescription } from '../media/index.js';
import type { MarkdownAlt } from './image-alt.js';
import { isArtReference } from './art-keys.js';
import { IMAGE_FIXES, checkImageReference } from './media.js';
import {
  type AssetNote,
  type AssetPlace,
  type AssetStep,
  type AssetUse,
  type BoundAsset,
  type UncheckedAsset,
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
  describeAsset: (asset: BoundAsset | UncheckedAsset, place: AssetPlace) => Promise<MediaDescription>;
  /** The page result so far: its `country` field picks the variant of an art key, its language an item's alt text. */
  result: Pick<PageResult, 'fields' | 'id' | 'lang' | 'source'>;
  /** The folder whose `_art/` the page's art keys resolve in (art-keys.ts artRootOf); absent: `contentRoot`. */
  artRoot?: string | undefined;
}

/** Where a reference stands: its position, and its occurrence id when it is not an image in Markdown. */
export interface ReferencePlace {
  at: SourcePosition;
  occ?: string;
}

export interface FoundImage {
  ok: true;
  description: DescribedImage;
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

/** The occurrence of a place: its own, or that of the image in Markdown at its position. */
function occurrenceOf(facts: ImageLookupFacts, { at, occ }: ReferencePlace): string {
  const occurrence = occ ?? facts.occurrences.images.get(placeKey(at));
  if (occurrence === undefined) throw new Error(`Generator bug: the image at ${placeKey(at)} has no occurrence`);
  return occurrence;
}

/** Tells who asks about art keys which file this one is on this page; null: none. */
function tellArtUse(facts: ImageLookupFacts, reference: string, place: ReferencePlace, file: string | null): void {
  if (facts.artUses === undefined || !isArtReference(reference)) return;
  const { source } = facts.result;
  const occ = occurrenceOf(facts, place);
  facts.artUses.shows({ source, occ, reference: reference.trim(), country: countryOf(facts), file });
}

async function fileImage(
  facts: ImageLookupFacts,
  reference: string,
  place: ReferencePlace,
): Promise<FoundImage | ImageProblem> {
  const { contentRoot, absoluteFile, artRoot } = facts;
  const input = { contentRoot, sourceFile: absoluteFile, reference, country: countryOf(facts), artRoot };
  const checked = await checkImageReference(input);
  tellArtUse(facts, reference, place, checked.ok ? checked.source : null);
  if (!checked.ok) return checked;
  const description = await facts.describeMedia(checked.source);
  if (!description.ok) return refusedDescription(description);
  return { ok: true, description, altFor: (written) => written };
}

/** Says a remark once a page, at the first reference it is about. */
function noteOnce({ report, assetNotes }: ImageLookupFacts, note: AssetNote, at: SourcePosition): void {
  if (assetNotes.has(note.message)) return;
  assetNotes.add(note.message);
  report('CONTENT_ASSET_UNCHECKED', at, note.message, note.fix);
}

const NO_ALT_FIX =
  'Give the picture a description in the media catalog, for every page that shows it, or describe it here: ' +
  '`![what the image shows](asset:…)`. If it is only decorative, put a space between the brackets: `![ ](asset:…)`.';

/** The item's alt text where the author wrote none; the use then says that the page took it. */
function itemAlt(asset: BoundAsset, use: AssetUse, language: string) {
  return (written: MarkdownAlt): MarkdownAlt => {
    if (!written.missing) return written;
    const alt = asset.alt(language);
    if (alt === null || alt.trim() === '') return { ...written, fix: NO_ALT_FIX };
    use.took.alt = alt;
    return { text: alt, missing: false };
  };
}

async function assetImage(
  facts: ImageLookupFacts,
  reference: string,
  where: ReferencePlace,
): Promise<FoundImage | ImageProblem> {
  const { at } = where;
  const { source, id, lang } = facts.result;
  const place: AssetPlace = { reference: reference.trim(), occ: occurrenceOf(facts, where), source, pageId: id };
  const asset = await facts.assets.resolve(place);
  if (asset.kind === 'problem') return { ok: false, code: asset.code, message: asset.message, fix: asset.fix };
  if (asset.kind === 'unchecked') noteOnce(facts, asset.note, at);
  const description = await facts.describeAsset(asset, place);
  if (!description.ok) return refusedDescription(description);
  // Nobody knows the item's alt text here: its absence is not the author's to fix yet.
  if (asset.kind === 'unchecked') {
    return { ok: true, description, altFor: ({ text }) => ({ text, missing: false }) };
  }
  const use = facts.assetUses.add(place, at, asset);
  return { ok: true, description, altFor: itemAlt(asset, use, lang ?? SHELL_LANG) };
}

/** The picture an image reference names, or the problem to report at it. */
export function lookUpImage(
  facts: ImageLookupFacts,
  reference: string,
  place: ReferencePlace,
): Promise<FoundImage | ImageProblem> {
  return isAssetReference(reference) ? assetImage(facts, reference, place) : fileImage(facts, reference, place);
}
