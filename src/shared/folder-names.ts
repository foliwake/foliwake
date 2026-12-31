// The names in folders as the disk has them, each folder listed once. Whoever checks the exact letter case of many
// files of one folder shares one object, so the folder is not listed again for each of them. It lives as long as one
// reading (one build of the pages, one scan of a source) and is never kept for a later one. What is not in it may have
// come after its folder was listed: before a file that is there is called missing, a new object is asked.
import { readdir } from 'node:fs/promises';
import path from 'node:path';

/** The names of one folder, and the first of them for each spelling in small letters. */
interface Listing {
  names: ReadonlySet<string>;
  /** Made at the first name that is not there. */
  spellings: ReadonlyMap<string, string> | null;
}

function spellingsOf(names: Iterable<string>): Map<string, string> {
  const spellings = new Map<string, string>();
  for (const name of names) {
    const small = name.toLowerCase();
    if (!spellings.has(small)) spellings.set(small, name);
  }
  return spellings;
}

export class FolderNames {
  readonly #listings = new Map<string, Promise<Listing | null>>();

  /** Whether the folder lists exactly this name; false for a folder that cannot be read. */
  async has(folder: string, name: string): Promise<boolean> {
    const listing = await this.#listingOf(folder);
    return listing !== null && listing.names.has(name);
  }

  /** The name that differs from this one only in letter case, the first in the order of the folder. */
  async near(folder: string, name: string): Promise<string | undefined> {
    const listing = await this.#listingOf(folder);
    if (listing === null) return undefined;
    listing.spellings ??= spellingsOf(listing.names);
    return listing.spellings.get(name.toLowerCase());
  }

  #listingOf(folder: string): Promise<Listing | null> {
    const key = path.resolve(folder);
    const known = this.#listings.get(key);
    if (known !== undefined) return known;
    const listing = readdir(key).then(
      (names) => ({ names: new Set(names), spellings: null }),
      () => null,
    );
    this.#listings.set(key, listing);
    return listing;
  }
}
