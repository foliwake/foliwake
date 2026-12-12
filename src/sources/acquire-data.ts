// The data-file checks of one page's acquisition (acquire-page.ts), only on a site with data files: every data
// link was supplied as media, each data file is within its class limit, and how a refused media name is named.
import { dataMaxBytesOf } from './data-helpers.js';
import { dataReferences } from './plugin-helpers.js';
import type { JobContext } from './sync-job.js';

/** What the page brings: its Markdown, its document path and the site's default dialect. */
interface LinkingPage {
  markdown: Uint8Array;
  document: string;
  authoringDefault: string | null;
}

/** The message of each data link of the page that the plugin did not supply (none without data files). */
export function unsuppliedDataLinks(job: JobContext, page: LinkingPage, written: { has(path: string): boolean }) {
  const options = { dataExtensions: job.options.dataExtensions ?? null, authoringDefault: page.authoringDefault };
  return dataReferences(page.markdown, page.document, options)
    .filter((ref) => !written.has(ref.path))
    .map(
      (ref) =>
        `${page.document}: data file ${job.redact(ref.reference)} is linked but the plugin supplied no media for it`,
    );
}

/** What a media name may be on this site, for the message that refuses one. */
export function mediaWords(job: JobContext): string {
  return job.options.dataExtensions ? 'image or data file path' : 'image path';
}

/**
 * Why a data file, companion record or companion file is over its class limit (data-helpers dataMaxBytesOf),
 * whichever way its bytes came (read, shared in this sync or reused from the base); null when it fits.
 */
export function dataLimitProblem(job: JobContext, target: string, bytes: Uint8Array): string | null {
  const limit = job.options.dataExtensions ? dataMaxBytesOf(target) : null;
  if (limit === null || bytes.byteLength <= limit) return null;
  return `${target} has ${bytes.byteLength} bytes (limit ${limit})`;
}
