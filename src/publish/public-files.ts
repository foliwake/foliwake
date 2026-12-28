// What a preview says of restricted pages that link files of the media catalog (docs/contracts/media-catalog.md §8.1):
// the page is closed by the `access.yaml` of its code, and the file is public under its address once it is published.
// Said for the pages a preview built, and nothing is read when none of them links such a file.
import { ACCESS_FILE, type AccessConfig, isOpenPath, parseAccessConfig } from '@foliwake/release-formats/access';

import type { Store } from '../store/types.js';
import { splitFiles } from './catalog-files.js';
import { readListedCodeFile } from './code-artifact.js';
import { listPages } from './code-change-warnings.js';
import { type CodeReleaseId, codeReleaseKey } from './records.js';
import type { PreparedEntry } from './snapshot.js';

/** The access rules of a stored code release; null: it has none. They were checked when the code was prepared. */
async function accessOf(store: Pick<Store, 'get'>, code: CodeReleaseId, record: unknown): Promise<AccessConfig | null> {
  const bytes = await readListedCodeFile(store, code, ACCESS_FILE, record);
  return bytes === null ? null : (parseAccessConfig(bytes).config ?? null);
}

export function publicFiles(store: Pick<Store, 'get'>, readStoredRecord: (key: string) => Promise<unknown>) {
  /** One sentence naming the restricted pages of `prepared` whose files are public; none when there is no such page. */
  async function publicFilesNote(code: CodeReleaseId, prepared: readonly PreparedEntry[]): Promise<string[]> {
    const linking = prepared.filter(({ entry }) => splitFiles(entry).catalog.length > 0);
    if (linking.length === 0) return [];
    const access = await accessOf(store, code, await readStoredRecord(codeReleaseKey(code)));
    if (access === null) return [];
    const closed = linking.filter(({ path }) => !isOpenPath(access, path)).map(({ entry }) => entry.page_id);
    if (closed.length === 0) return [];
    const { named } = listPages(closed);
    return [
      'These pages are restricted, and the files of the media catalog they link are not: once published, anyone with ' +
        `the address of such a file can download it: ${named}.`,
    ];
  }

  return { publicFilesNote };
}
