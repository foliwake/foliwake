// Items of the media catalog on a page (docs/contracts/media-catalog.md §6, §7): `asset:<path>` or `asset:~<id>`
// wherever an image path stands, or the address of a link (catalog-links.ts). The content generator knows only the
// scheme and where each reference is; which item and version a reference means is told by the `PageAssets` the caller
// brings (src/catalog/page-assets.ts), because that differs: a sync resolves names, a preview binds versions, a working
// folder asks a server. A page then lists its uses, the versions they bind and the items its names mean
// (`PageAssetUse`).
import type { Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';

import { occurrenceId } from '../bindings/occurrences.js';
import type { MediaDescription } from '../media/index.js';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { type PlacedImage, definitionsOf, placedImageReferences, placedLinks } from './page-image-references.js';

export const ASSET_SCHEME = 'asset:';

/** Whether a reference names an item of the media catalog (`asset:…`), valid or not. */
export const isAssetReference = (reference: string): boolean => reference.trim().startsWith(ASSET_SCHEME);

/** The stored file of a bound version, as `metadata.assets` keeps it (contract §7.1). */
export interface AssetVersion {
  sha256: string;
  /** The format's extension, without the dot. */
  ext: string;
  kind: string;
  bytes: number;
  class: 'media' | 'private';
  /** Only of the kind `file`: the extension the author's file had, without the dot. */
  original?: string;
}

/** What a place of a page takes: a picture that it shows, or a file that it links. */
export type AssetUseKind = 'image' | 'file';

/** One row of the uses record `asset-uses/1` (contract §7.1). */
export interface AssetUse {
  occ: string;
  /** The reference as the author wrote it. */
  as: string;
  use: AssetUseKind;
  /** The bound version, `<item id>@<n>`. */
  to: string;
  /** Every value the HTML took from the item: its alt text, when the author wrote none; the name of a linked file. */
  took: { alt?: string; name?: string };
}

/** What a page took from the catalog. */
export interface PageAssetUse {
  /** In document order, the page image first. */
  uses: AssetUse[];
  /** `<item id>@<n>` → its file, exactly the versions the uses bind. */
  versions: Record<string, AssetVersion>;
  /** Reference as written → item id: part of the page's source identity (shared/page-inputs.ts). */
  items: Record<string, string>;
}

/** Where a reference is: its occurrence, and the page (its file below the content root, its ID when it has one). */
export interface AssetPlace {
  reference: string;
  occ: string;
  use: AssetUseKind;
  source: string;
  pageId: string | null;
  /**
   * Where the page is told of a problem with it; line 0: the page image, which is told of at the first line. Absent:
   * a use of a finished page is looked up again, and nothing is told.
   */
  at?: SourcePosition;
}

/** A remark on a page's media, reported once a page (CONTENT_ASSET_UNCHECKED). */
export interface AssetNote {
  message: string;
  fix: string;
}

/** The version a reference means here. */
export interface BoundAsset {
  kind: 'bound';
  item: string;
  n: number;
  version: AssetVersion;
  /** The item's alt text in a language; null when it has none. */
  alt(language: string): string | null;
  /** `foliwake dev` only: where a link to the file leads there; absent: the address the file is published at. */
  address?: string;
  /** The file name a reviewed page gave a link; absent: it is made from the reference (file-names.ts). */
  name?: string;
}

/** Local work only: a reference nobody could check. The page shows a placeholder and says why. */
export interface UncheckedAsset {
  kind: 'unchecked';
  note: AssetNote;
}

/**
 * `foliwake dev` only: a picture of the author's own drafts folder, shown in the place of the item it is a draft of. It
 * is no use of an item, so nothing of it is recorded in the page; no other build has one.
 */
export interface DraftAsset {
  kind: 'draft';
  /** The name it stands for: `signs/left-arm`. */
  name: string;
  /** The alt text of the item with that name; null: there is none; undefined: nobody could be asked. */
  alt(language: string): string | null | undefined;
}

/** What a place of a page may be given. */
export type ShownAsset = BoundAsset | UncheckedAsset | DraftAsset;

export interface AssetProblem {
  kind: 'problem';
  code: string;
  message: string;
  fix: string;
}

export type AssetAnswer = ShownAsset | AssetProblem;

/** How the references of a build are resolved, and what the pictures behind them look like. */
export interface PageAssets {
  /** Told every item the pages of a build name, before the first is resolved (buildSite), to look them up together. */
  prepare?(references: readonly string[]): Promise<void>;
  resolve(place: AssetPlace): Promise<AssetAnswer>;
  describe(asset: ShownAsset, place: AssetPlace): Promise<MediaDescription>;
  /**
   * Told once everything there is to say of a place was said: what its name means was looked up and is right, or its
   * problem is reported. A place that is resolved and never told of here was not checked to the end. Absent: nobody
   * asks.
   */
  checked?(place: AssetPlace): void;
  /** Asked before a page links a file: refuses the whole build when it cannot be delivered. Absent: nothing to ask. */
  requireFile?(asset: BoundAsset, place: AssetPlace): Promise<void>;
}

/** The answer of a build that has no catalog at all: never a placeholder, so that nothing unbound is published. */
const NO_CATALOG: AssetProblem = {
  kind: 'problem',
  code: 'CONTENT_ASSET_UNAVAILABLE',
  message: 'This page names an item of the media catalog, and there is no catalog here to look it up in.',
  fix: 'Use a file beside the page, or preview the page on its site.',
};

const WITHOUT_CATALOG: PageAssets = {
  resolve: async () => NO_CATALOG,
  describe: async () => ({ ok: false, code: NO_CATALOG.code, message: NO_CATALOG.message }),
};

/** The occurrence ids of a page's places, by position: from the source alone, before anything is resolved. */
export interface AssetOccurrences {
  /** Position of an image in Markdown that names an item → `body:image:<n>`. */
  images: ReadonlyMap<string, string>;
  /** Position of a link in Markdown that names an item → `body:file:<n>`. */
  files: ReadonlyMap<string, string>;
  /** Position of a component fence → its ordinal among the page's fences. */
  fences: ReadonlyMap<string, number>;
}

export const placeKey = ({ line, column }: SourcePosition): string => `${line}:${column}`;

/** The places of a page that may name items, in document order. */
function assetOccurrences(tree: Root): AssetOccurrences {
  const definitions = definitionsOf(tree);
  const images = new Map<string, string>();
  const fences = new Map<string, number>();
  visitParents(tree, (node) => {
    if (!node.position) return;
    const key = placeKey(node.position.start);
    if (node.type === 'code' && node.lang === 'component') fences.set(key, fences.size + 1);
    if (node.type !== 'image' && node.type !== 'imageReference') return;
    const url = node.type === 'image' ? node.url : definitions.get(node.identifier)?.url;
    if (url !== undefined && isAssetReference(url)) images.set(key, occurrenceId('body', 'image', images.size + 1));
  });
  return { images, files: fileOccurrences(tree), fences };
}

function fileOccurrences(tree: Root): Map<string, string> {
  const named = placedLinks(tree).filter(({ reference }) => isAssetReference(reference));
  return new Map(named.map((link, index) => [placeKey(link), occurrenceId('body', 'file', index + 1)]));
}

/** The occurrence of a field of a component fence: `steps[0].image.src` of the second → `block:2:steps-0-image-src`. */
export function fieldOccurrence(fence: number, field: string): string {
  const name = field
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^-|-$/g, '');
  return occurrenceId('block', fence, name);
}

/** The uses of one page as they are found, each with where it stands. */
export class AssetUses {
  readonly #found: { use: AssetUse; at: SourcePosition; bound: BoundAsset }[] = [];

  add(place: AssetPlace, at: SourcePosition, bound: BoundAsset): AssetUse {
    const use: AssetUse = {
      occ: place.occ,
      as: place.reference,
      use: place.use,
      to: `${bound.item}@${bound.n}`,
      took: {},
    };
    this.#found.push({ use, at, bound });
    return use;
  }

  /** What the page took, as its result has it; nothing when it names no item. */
  toResult(): { assets?: PageAssetUse } {
    if (this.#found.length === 0) return {};
    const rows = [...this.#found].sort((a, b) => a.at.line - b.at.line || a.at.column - b.at.column);
    const versions = new Map(rows.map(({ use, bound }) => [use.to, bound.version]));
    const items = new Map(rows.map(({ use, bound }) => [use.as, bound.item]));
    const assets: PageAssetUse = {
      uses: rows.map(({ use }) => use),
      versions: Object.fromEntries([...versions].sort(([a], [b]) => (a < b ? -1 : 1))),
      items: Object.fromEntries([...items].sort(([a], [b]) => (a < b ? -1 : 1))),
    };
    return { assets };
  }
}

/** A reference to an item as it is written on a page, and where. */
export interface NamedAsset extends SourcePosition {
  reference: string;
  /** The occurrence that a build resolves it as (AssetPlace `occ`). */
  occ: string;
}

export const PAGE_IMAGE_OCCURRENCE = occurrenceId('front', 'image');

/**
 * Every item a page names, whether or not the code it is compiled with shows it (a block it does not know): the page
 * image (`imageAt`), images in Markdown, image fields of component fences and links in Markdown, by the Markdown
 * parser's own reading, in the order of the page.
 */
export function namedAssets(
  tree: Root,
  pageImage: unknown,
  imageAt: SourcePosition = { line: 1, column: 1 },
): NamedAsset[] {
  const isNamed = ({ reference }: { reference: string }) => isAssetReference(reference);
  const front = typeof pageImage === 'string' ? [{ reference: pageImage, ...imageAt }].filter(isNamed) : [];
  const shown = placedImageReferences(tree).filter(isNamed);
  const linked = placedLinks(tree).filter(isNamed);
  if (front.length + shown.length + linked.length === 0) return [];
  const { images, files, fences } = assetOccurrences(tree);
  const occurrenceOf = (image: PlacedImage): string => {
    const key = placeKey(image);
    return image.field === undefined ? images.get(key)! : fieldOccurrence(fences.get(key)!, image.field);
  };
  const named = [
    ...front.map((image) => ({ ...image, occ: PAGE_IMAGE_OCCURRENCE })),
    ...shown.map((image) => ({ ...image, occ: occurrenceOf(image) })),
    ...linked.map((link) => ({ ...link, occ: files.get(placeKey(link))! })),
  ];
  const inOrder = named.sort((a, b) => a.line - b.line || a.column - b.column);
  return inOrder.map(({ reference, line, column, occ }) => ({ reference: reference.trim(), line, column, occ }));
}

/** What the images and links of one page need to name items (image-lookup.ts, catalog-links.ts). */
export interface AssetStep {
  assets: PageAssets;
  assetUses: AssetUses;
  /** Filled by `readAssetNames`, before a block takes its nodes out of the tree. */
  occurrences: AssetOccurrences;
  /** Remarks on the page's media that were made already. */
  assetNotes: Set<string>;
}

export const assetStepOf = (assets: PageAssets | null | undefined): AssetStep => ({
  assets: assets ?? WITHOUT_CATALOG,
  assetUses: new AssetUses(),
  occurrences: { images: new Map(), files: new Map(), fences: new Map() },
  assetNotes: new Set(),
});

/** The page result as far as this step reads and fills it. */
interface NamingPage {
  fields?: Readonly<Record<string, unknown>> | undefined;
  assetNames?: NamedAsset[];
}

/** Reads which items a page names, and where; its section metadata must have left the tree (it is literal). */
export function readAssetNames(step: AssetStep, tree: Root, result: NamingPage): void {
  const named = namedAssets(tree, result.fields?.image);
  if (named.length === 0) return;
  result.assetNames = named;
  step.occurrences = assetOccurrences(tree);
}
