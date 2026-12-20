// The data-file checks of one page's acquisition (acquire-page.ts), only on a site with data files: every data
// link was supplied as media, each data file is within its class limit, and how a refused media name is named.
import { pointerPathOf } from '../files/pointer.js';
import { limitOf, sizeText } from '../files/size-limits.js';
import { dataFileKindOf, dataMaxBytesOf } from './data-helpers.js';
import { dataReferences } from './plugin-helpers.js';
import type { JobContext } from './sync-job.js';

/** What the page brings: its Markdown, its document path and the site's default dialect. */
interface LinkingPage {
  markdown: Uint8Array;
  document: string;
  authoringDefault: string | null;
}

/**
 * The message of each data link of the page that the plugin supplied neither as a file nor as a pointer file (none
 * without data files).
 */
export function unsuppliedDataLinks(job: JobContext, page: LinkingPage, written: { has(path: string): boolean }) {
  // A link to a collection input is refused by the render (CONTENT_DATA_IS_COLLECTION_INPUT), not reported here.
  const reserved = job.tables?.requests.map((request) => request.path) ?? null;
  const dataExtensions = job.options.dataExtensions ?? null;
  const options = { dataExtensions, authoringDefault: page.authoringDefault, reserved };
  return dataReferences(page.markdown, page.document, options)
    .filter((ref) => !written.has(ref.path) && !written.has(pointerPathOf(ref.path)))
    .map(
      (ref) =>
        `${page.document}: data file ${job.redact(ref.reference)} is linked but the plugin supplied no media for it`,
    );
}

/** What a media name may be on this site, for the message that refuses one. */
export function mediaWords(job: JobContext): string {
  return job.options.dataExtensions ? 'image or data file path' : 'image path';
}

// Why a data path is too large: a data file over its kind's limit on the site (named with the installation's
// ceiling), a record, companion or sidecar over its class limit; null when it fits.
function overLimit(job: JobContext, target: string, size: number): string | null {
  const kind = dataFileKindOf(target);
  if (kind === null) {
    const limit = dataMaxBytesOf(target);
    return limit === null || size <= limit ? null : `${target} has ${size} bytes (limit ${limit})`;
  }
  const limit = limitOf(kind, { limits: job.options.dataLimits });
  if (size <= limit.maxBytes) return null;
  const ceiling = `the installation allows up to ${sizeText(limit.ceilingBytes)}`;
  return `${target} has ${size} bytes (this site's ${kind.id} limit is ${sizeText(limit.maxBytes)}; ${ceiling})`;
}

/**
 * Why a data file (over its kind's limit on the site), companion record or companion file (over its class limit,
 * data-helpers dataMaxBytesOf) is too large, whichever way its bytes came (read, shared in this sync or reused from
 * the base); null when it fits.
 */
export function dataLimitProblem(job: JobContext, target: string, bytes: Uint8Array): string | null {
  return job.options.dataExtensions ? overLimit(job, target, bytes.byteLength) : null;
}
