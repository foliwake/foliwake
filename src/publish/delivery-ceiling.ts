// The largest file that what delivers a site can send (docs/contracts/media-catalog.md §7.2). The media catalog takes
// files of up to 5 GB, a Worker sends up to its `MAX_ASSET_BYTES`: a page with a larger one would lead its readers to a
// `503`. So no release is made that links one, in any way to a release: the check runs on the composed release, with
// the one of the data files (data-limit.ts), and where a page is prepared, to name the file as its author did.
import type { DeliveryCeiling } from '../sites/delivery-ceiling.js';
import { sizeText } from '../files/size-limits.js';
import type { LinkedFile } from './catalog-files.js';
import { PublishError } from './errors.js';

const fixOf = ({ isStated }: DeliveryCeiling): string => {
  const now = isStated ? 'the site states this limit' : 'this is the default of a Worker';
  return (
    `Link a smaller file. Or, if the Worker sends larger ones (${now}), write its MAX_ASSET_BYTES as "maxAssetBytes" ` +
    'beside "provider": "cloudflare" in the "cache" setting of the site.'
  );
};

/** The refusal of a file too large to be delivered; null: it can be, or nothing is known that limits it. */
export function undeliverable(what: string, bytes: number, ceiling: DeliveryCeiling | null): PublishError | null {
  if (ceiling === null || bytes <= ceiling.maxBytes) return null;
  const size = `${what} is ${sizeText(bytes)}, and the Worker that delivers this site sends files of at most`;
  return new PublishError('PUBLISH_DATA_LIMIT', `${size} ${sizeText(ceiling.maxBytes)}. ${fixOf(ceiling)}`);
}

/** Refuses a release that links a file, of the media catalog or a video, that cannot be delivered. */
export function refuseUndeliverable(files: Iterable<LinkedFile>, ceiling: DeliveryCeiling | null): void {
  for (const { name, bytes, pages } of files) {
    const refused = undeliverable(`The file ${JSON.stringify(name)} of the page "${pages[0]}"`, bytes, ceiling);
    if (refused) throw refused;
  }
}
