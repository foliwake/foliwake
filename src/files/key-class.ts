// Key classes (docs/contracts/media-catalog.md §8): where a kind's bytes are stored, and so who may ever read them.
//
//   media      `media/<sha256>.<ext>`: delivered by origins once a committed live release lists the key
//   private    `private/<sha256>.<ext>`: read by the engine's authenticated API only. No origin, read broker,
//              preview or branch host and no public address reads such a key, in any way of reading
//
// A kind's class is fixed by the registry (src/files/kinds.ts): an image original is `private`, every data file
// `media`. The same bytes may be stored in both classes; they are then two objects, on purpose.

export type KeyClass = 'media' | 'private';

const PREFIX_OF_CLASS: Readonly<Record<KeyClass, string>> = Object.freeze({ media: 'media/', private: 'private/' });

/** The stored key of bytes of a class: `<class>/<sha256><ext>`, the extension with its dot. */
export function storedKeyOf(keyClass: KeyClass, sha256: string, ext: string): string {
  return `${PREFIX_OF_CLASS[keyClass]}${sha256}${ext}`;
}

/** Whether a store key is of the private class: never sent by an origin. */
export const isPrivateKey = (key: string): boolean => key.startsWith(PREFIX_OF_CLASS.private);
