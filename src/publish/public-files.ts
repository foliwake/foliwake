// What a preview says of restricted pages that link files of the media catalog (docs/contracts/media-catalog.md §8.1):
// the page is closed, and the file is public under its address once it is published. Pages are closed by the
// `access.yaml` of the code that the preview names, and on a delivery Worker all of them are without that file. Any
// other delivery without it is not known to close a page. Said for the pages a preview built, and nothing is read when
// none of them links such a file.
import { ACCESS_FILE, type AccessConfig, isOpenPath, parseAccessConfig } from '@foliwake/release-formats/access';

import type { DeliveryCeiling } from '../sites/delivery-ceiling.js';
import type { Store } from '../store/types.js';
import { splitFiles } from './catalog-files.js';
import { readListedCodeFile } from './code-artifact.js';
import { listPages } from './code-change-warnings.js';
import type { PublisherCore } from './publisher-core.js';
import { type CodeReleaseId, codeReleaseKey } from './records.js';
import type { PreparedEntry } from './snapshot.js';

/** The access rules of a stored code release; null: it has none. They were checked when the code was prepared. */
async function accessOf(store: Pick<Store, 'get'>, code: CodeReleaseId, record: unknown): Promise<AccessConfig | null> {
  const bytes = await readListedCodeFile(store, code, ACCESS_FILE, record);
  return bytes === null ? null : (parseAccessConfig(bytes).config ?? null);
}

/** `delivery`: what a Worker can send, so null means that the site is not known to be delivered by one. */
export function publicFiles(
  { store, readStoredRecord }: Pick<PublisherCore, 'store' | 'readStoredRecord'>,
  delivery: DeliveryCeiling | null,
) {
  const isClosed = (access: AccessConfig | null, path: string): boolean =>
    access === null ? delivery !== null : !isOpenPath(access, path);

  /** One sentence naming the restricted pages of `prepared` whose files are public; none when there is no such page. */
  async function publicFilesNote(code: CodeReleaseId, prepared: readonly PreparedEntry[]): Promise<string[]> {
    const linking = prepared.filter(({ entry }) => splitFiles(entry).catalog.length > 0);
    if (linking.length === 0) return [];
    const access = await accessOf(store, code, await readStoredRecord(codeReleaseKey(code)));
    const closed = linking.filter(({ path }) => isClosed(access, path)).map(({ entry }) => entry.page_id);
    if (closed.length === 0) return [];
    return [
      'These pages are restricted, and the files of the media catalog they link are not: once published, anyone with ' +
        `the address of such a file can download it: ${listPages(closed).named}.`,
    ];
  }

  return { publicFilesNote };
}
