// The caches in a site's state folder that the server fills again by itself, and nothing else reads: a backup leaves
// them out, and names every other file. A new cache of that kind is added here, next to the settings that place it.
// `*` stands for the id of a source.
const REBUILT_CACHES: readonly string[][] = [
  ['cache', 'media'], // variants of images (config-resolve.ts, mediaCacheDir)
  ['cache', 'originals'], // originals of the media catalog, which the storage holds (publish/snapshot.ts)
  ['cache', 'pages'], // processed pages (content/page-cache.ts)
  ['sources', '*', 'acquisition'], // downloads of a source (sources/acquisition)
  ['sources', '*', 'item-cache'], // items as a source delivered them (sources/item-cache.ts)
];

/** Whether a folder, by its steps below the state folder of a site, is such a cache. */
export const isRebuiltCacheFolder = (steps: readonly string[]): boolean =>
  REBUILT_CACHES.some(
    (cache) => cache.length === steps.length && cache.every((step, i) => step === '*' || step === steps[i]),
  );
