// Pages bound to pictures of a media catalog, for the storage graph tests: the entry's binding and its uses record as
// the publisher makes them (src/catalog/asset-binding.ts), and the private originals behind them. A picture is
// `{ item, n, as, file, bytes, ext }`: the item's number, the version, the reference as written, the number of its file.
import { assetBinding, objectKeyOf } from '../../dist/catalog/index.js';
import { HEX } from './graph-site.js';

/** The ID of item number `n`. */
export const itemId = (n) => `as_${String(n).padStart(20, '0')}`;

export const picture = (item, n, over = {}) => ({ item, n, as: `asset:p/${item}`, file: item * 100 + n, ...over });

const versionOf = ({ file, bytes = 40 + (file % 10), ext = 'png' }) => ({
  sha256: HEX(file),
  ext,
  kind: 'image',
  bytes,
  class: 'private',
});

const nameOf = ({ item, n }) => `${itemId(item)}@${n}`;

export const versionNode = (picture) => `item:${nameOf(picture)}`;
export const originalKey = (picture) => objectKeyOf(versionOf(picture));

function boundPage(pictures) {
  const uses = pictures.map((each, i) => {
    return { occ: `body:image:${i + 1}`, as: each.as, use: 'image', to: nameOf(each), took: {} };
  });
  return assetBinding({ uses, versions: Object.fromEntries(pictures.map((each) => [nameOf(each), versionOf(each)])) });
}

/** `entry` bound to `pictures`. */
export const withPictures = (entry, pictures) => ({
  ...entry,
  metadata: { ...entry.metadata, assets: boundPage(pictures).binding },
});

export const usesKeyOf = (pictures) => boundPage(pictures).upload.key;

/** Stores the uses record of each list of pictures and the originals behind them, but for the keys in `missing`. */
export async function putPictures(store, lists, missing = []) {
  const put = (key, bytes, type) => (missing.includes(key) ? null : store.putCreateOnly(key, bytes, type));
  for (const pictures of lists) {
    const { upload } = boundPage(pictures);
    await put(upload.key, upload.bytes, upload.contentType);
    for (const each of pictures) await put(originalKey(each), Buffer.alloc(versionOf(each).bytes), 'image/png');
  }
}
