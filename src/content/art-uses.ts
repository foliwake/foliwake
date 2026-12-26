// Every use of an art key (art-keys.ts) as the generator itself resolves it, for work that replaces the keys by names
// of the media catalog (src/asset-import/): which file a key is on a page depends on the page's country, and where a
// reference stands is for the Markdown parser to say. The keys a page names are told apart from those it shows, so a
// key nobody resolved, in a block the code does not know for example, is seen as missing.

/** One place of a page that names an art key. */
export interface ArtUse {
  /** The page's file, below the content root. */
  source: string;
  /** Its occurrence id (src/bindings/occurrences.ts): the one the place has once its key is written `asset:…`. */
  occ: string;
  /** The reference as written: `art:signs/yield`. */
  reference: string;
  /** The page's country, which picks the variant; null without one. */
  country: string | null;
  /** The picture's file below the content root; null when the key has none for this page. */
  file: string | null;
}

/** Who is told. A page can be made more than once; it then says the same again. */
export interface ArtUses {
  /** Every art reference of a page, one for each place, by the parser's reading alone. */
  names(source: string, references: readonly string[]): void;
  shows(use: ArtUse): void;
}
