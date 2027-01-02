// The pictures of the media catalog that a lookup shows (docs/contracts/releases-delivery.md §3.10). A preview asks the
// catalog, once, which version each name means now, and makes the public files of each picture as a page does. What it
// found is kept in the version object; whoever makes the same records again takes it from there and asks nobody.
import {
  type LookupMedia,
  lookupMediaKeys,
  type LookupPicture,
  type LookupVersionId,
} from '@foliwake/release-formats/lookups';
import { cdnImageUrl } from '@foliwake/release-formats/media-urls';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import {
  AssetIndex,
  CatalogUnreadable,
  OriginalUnavailable,
  badReference,
  factsOf,
  nameOf,
  storedOriginals,
  unknownAsset,
  usableAsset,
} from '../catalog/index.js';
import type { PictureProblem, PicturesOf } from '../collections/lookup-pictures.js';
import { storedVersion } from '../collections/stored-lookups.js';
import type { BoundAsset } from '../content/page-assets.js';
import { imageLimitsOf } from '../files/size-limits.js';
import {
  type DescribedImage,
  type MediaArtifact,
  type PictureExtension,
  createPublishMediaProvider,
} from '../media/index.js';
import { mapBounded } from '../shared/bounded.js';
import { PublishError } from './errors.js';
import { hasObject } from './lookup-objects.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublisherSettings } from './publisher-settings.js';
import { mediaCacheDirOf, originalsCacheDirOf } from './snapshot.js';

/** How many pictures are made at once. Their files are sent and dropped one picture after the other. */
const AT_ONCE = 8;

export type PictureSettings = Pick<PublisherSettings, 'assets' | 'dbPath' | 'imageResize' | 'data'>;

type Found = LookupMedia | PictureProblem;

const unavailable = (message: string, cause: unknown): PublishError =>
  new PublishError('PUBLISH_BINDING_UNAVAILABLE', `${message} Nothing was changed.`, { cause });

/** `files`: the public files that were made of it; the largest is its `src`. */
function pictureOf({ src, srcset, width, height }: DescribedImage, files: readonly MediaArtifact[]): LookupPicture {
  const { contentType } = files.find(({ key }) => `/${key}` === src)!;
  return {
    src,
    srcset: srcset.map((item) => ({ src: item.url, width: item.width })),
    type: contentType,
    width,
    height,
  };
}

/** The pictures of stored versions, by name; the first version that has a name tells it. */
async function picturesIn(store: PublisherCore['store'], versions: readonly LookupVersionId[]) {
  const kept = new Map<string, LookupMedia>();
  for (const id of versions) {
    for (const entry of (await storedVersion(store, id))?.media ?? []) {
      if (!kept.has(entry.reference)) kept.set(entry.reference, entry);
    }
  }
  return kept;
}

type Files = Pick<PublisherCore, 'store'>;

/** The public files of pictures, as a page has them made. */
function pictureFiles({ store }: Files, { dbPath, imageResize, data }: PictureSettings) {
  const originalOf = storedOriginals(store, originalsCacheDirOf(dbPath));
  /** With a CDN, each width is an address of it, made of the stored file; an SVG has none. */
  const isAddressNow = ({ src }: LookupPicture, of: { src: string; width: number }): boolean =>
    imageResize?.by === 'cdn'
      ? of.src === cdnImageUrl(imageResize.cdnBase, of.width, src)
      : of.src.startsWith('/media/');

  /** Whether an earlier picture can be taken as it is: made with the settings of now, its files all there. */
  async function isWhole(entry: LookupMedia): Promise<boolean> {
    if (!entry.picture.srcset.every((of) => isAddressNow(entry.picture, of))) return false;
    for (const key of lookupMediaKeys([entry])) if (!(await hasObject(store, key))) return false;
    return true;
  }

  /** One picture: its original read, its public files made and sent. */
  async function made(reference: string, { item, n, version }: BoundAsset): Promise<Found> {
    const media = createPublishMediaProvider({
      contentRoot: '/', // no file of a folder is read
      limits: imageLimitsOf(data),
      cacheDir: mediaCacheDirOf(dbPath),
      resize: imageResize,
    });
    const ext = `.${version.ext}` as PictureExtension;
    const label = JSON.stringify(reference);
    try {
      const described = await media.describeOriginal({
        sha256: version.sha256,
        ext,
        label,
        read: () => originalOf(version),
      });
      if (!described.ok) return { problem: described.message };
      const files = media.artifacts();
      for (const { key, bytes, contentType } of files) await putEntryObject(store, key, bytes, contentType);
      return { reference, version: `${item}@${n}`, picture: pictureOf(described, files) };
    } catch (error) {
      if (!(error instanceof OriginalUnavailable)) throw error;
      throw unavailable(`${label} (version ${n} of ${item}) cannot be shown: ${error.message}.`, error);
    }
  }

  return { isWhole, made };
}

/** What the names of the catalog mean now. */
function picturesNamed({ assets }: PictureSettings) {
  async function catalogIndex(): Promise<AssetIndex | null> {
    if (!assets) return null;
    try {
      return new AssetIndex((await assets.catalog.read()).state);
    } catch (error) {
      if (!(error instanceof CatalogUnreadable)) throw error;
      throw unavailable(error.message, error);
    }
  }

  function foundNow(index: AssetIndex, reference: string) {
    const name = nameOf(reference);
    if (typeof name === 'string') return badReference(reference, name);
    const item = index.find(name);
    if (item === null) return unknownAsset(reference, name.by === 'path' ? index.near(name.path) : []);
    return usableAsset(factsOf(item), { reference, use: 'image', maxBytes: assets!.maxBytes });
  }

  /** The current version of the item that a name means, when a picture can be shown of it. */
  function boundNow(index: AssetIndex, reference: string): BoundAsset | PictureProblem {
    const found = foundNow(index, reference);
    return found.kind === 'bound' ? found : { problem: `${found.message} ${found.fix}` };
  }

  return { catalogIndex, boundNow };
}

export function lookupPictures(core: Files, settings: PictureSettings) {
  const { store } = core;
  const { isWhole, made } = pictureFiles(core, settings);
  const { catalogIndex, boundNow } = picturesNamed(settings);

  /** `earlier`: versions whose pictures are taken as they are, where a name still means the same version of its item. */
  const picturesNow =
    (earlier: readonly LookupVersionId[]): PicturesOf =>
    async (references) => {
      const index = await catalogIndex();
      if (index === null) {
        const problemOf = (name: string) => `${JSON.stringify(name)} names an item, and this site has no media catalog`;
        return new Map(references.map((reference) => [reference, { problem: problemOf(reference) }]));
      }
      const kept = await picturesIn(store, earlier);
      const entries = await mapBounded(references, AT_ONCE, async (reference): Promise<[string, Found]> => {
        const bound = boundNow(index, reference);
        if ('problem' in bound) return [reference, bound];
        const before = kept.get(reference);
        const isSame = before?.version === `${bound.item}@${bound.n}` && (await isWhole(before));
        return [reference, isSame ? before : await made(reference, bound)];
      });
      return new Map(entries);
    };

  /** The pictures that a stored version has; a name it does not have was not shown by the code that made it. */
  const picturesOfVersion =
    (id: LookupVersionId): PicturesOf =>
    async (references) => {
      const kept = await picturesIn(store, [id]);
      const again = 'was not shown before, so the collection has to be previewed again by its name';
      const problemOf = (name: string) => `the picture ${JSON.stringify(name)} ${again}`;
      return new Map(references.map((name) => [name, kept.get(name) ?? { problem: problemOf(name) }]));
    };

  return { picturesNow, picturesOfVersion };
}
