// The names in folders as the disk has them, each folder listed once. Whoever checks the exact letter case of many
// files of one folder shares one object, so the folder is not listed again for each of them. It lives as long as one
// reading (one build of the pages, one scan of a source) and is never kept for a later one. A file that came after its
// folder was listed is found (isExact). A rename that changes only the letter case, and a removal in the name a message
// proposes, may be noticed by the next reading; the pin that a publication reads does not change.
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
  /** Folders listed a second time, for a file that the first listing does not have. */
  readonly #renewed = new Set<string>();
  /** Files on the disk that no listing has: their folder lists them in another spelling than letter case. */
  readonly #unlisted = new Set<string>();

  /** Whether the folder lists exactly this name; false for a folder that cannot be read. */
  async has(folder: string, name: string): Promise<boolean> {
    const listing = await this.#listingOf(folder);
    return listing !== null && listing.names.has(name);
  }

  /**
   * Whether a file that is on the disk has exactly this name there. When its folder does not list it, it came later or
   * is written in another way: the folder is listed again, once for all such files. After that only a name that no
   * listed one explains is a reason for one more, and it is asked about once.
   */
  async isExact(folder: string, name: string): Promise<boolean> {
    if (await this.has(folder, name)) return true;
    const key = path.resolve(folder);
    if (!this.#renewed.has(key)) {
      this.#renewed.add(key);
      this.#listings.delete(key);
    }
    if (await this.has(folder, name)) return true;
    const file = path.join(key, name);
    if (this.#unlisted.has(file) || (await this.near(folder, name)) !== undefined) return false;
    this.#listings.delete(key);
    const isListed = await this.has(folder, name);
    if (!isListed) this.#unlisted.add(file);
    return isListed;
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
