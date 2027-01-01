// The Markdown pages of the working folders pinned into a combined content root (snapshots.ts resolveContentRoot):
// copied, read once with their native IDs, and given the page IDs that the identity state binds them to.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { checkFolderDocumentRoots, documentRootOf } from '../collections/document-roots.js';
import type { KnownFiles } from '../content/known-files.js';
import type { Digest } from '../shared/canonical.js';
import { mountFolder } from '../shared/mounts.js';
import { type SourceConfig, SourceError } from './config.js';
import { type BindingRow, type IdentityState, bindKey, bindPageIds, newBindingRows } from './identity.js';
import { pageMapperOf } from './mappings.js';
import { frontMatterId, isValidPageId, substituteFrontMatterId } from './plugin-helpers.js';
import { type SnapshotManifest, manifestPages } from './snapshot-manifest.js';
import { type SourceSite, compare } from './snapshot-records.js';
import { copyWorkingFolder } from './working-folder.js';

const READ_AT_ONCE = 16;

interface PinnedFile {
  absolute: string;
  bytes: Buffer;
  nativeId: string;
}

/** A pinned working folder with its pages: the files with a valid front-matter ID. */
interface PinnedFolder {
  source: SourceConfig;
  files: PinnedFile[];
}

/** What one content root is made of. Each tree tells its files as it is placed: no folder is listed again. */
export class PinnedPages {
  readonly folders: PinnedFolder[] = [];
  /** Every Markdown file of the root, absolute. */
  readonly markdown: string[] = [];
  /** The digest of each page of a snapshot, by its absolute file: what its manifest says, nothing is read. */
  readonly digests = new Map<string, Digest>();

  /** The files of a snapshot at `target`, read where they are (shared/mounts.ts): no link for each file. */
  async mountSnapshot(filesDir: string, target: string, manifest: Pick<SnapshotManifest, 'files'>): Promise<void> {
    await mountFolder(filesDir, target);
    for (const [file, digest] of manifestPages(manifest)) {
      const absolute = path.join(target, ...file.split('/'));
      this.markdown.push(absolute);
      this.digests.set(absolute, digest);
    }
  }

  /** What is known of the root without looking at it (content/known-files.ts), by names relative to `root`. */
  knownBelow(root: string): KnownFiles {
    const relative = (absolute: string): string => path.relative(root, absolute).split(path.sep).join('/');
    const digests = new Map([...this.digests].map(([file, digest]) => [relative(file), digest]));
    return { pages: this.markdown.map(relative), digests };
  }

  /** Notes the files of a tree placed at `target`; gives back its Markdown files, sorted. */
  addTree(target: string, placed: readonly string[]): string[] {
    const markdown = placed.filter((file) => file.endsWith('.md')).sort(compare);
    for (const file of markdown) this.markdown.push(path.join(target, ...file.split('/')));
    return markdown;
  }

  /** Copies a working folder to `target` and reads its pages; `reserved`: the roots of collections' documents. */
  async addFolder(source: SourceConfig, target: string, reserved: readonly string[] = []): Promise<void> {
    const copied = await copyWorkingFolder(source, target);
    await checkFolderDocumentRoots(target, reserved);
    const isDocument = documentRootOf(reserved);
    const markdown = this.addTree(
      target,
      copied.filter((file) => isDocument(file) === null),
    );
    const own = pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [] }]);
    const pages = markdown.filter((file) => own?.(file)?.kind !== 'ignore'); // an ignored file has no identity
    this.folders.push({ source, files: await readPages(target, pages) });
  }
}

/** The pages with a valid ID, in the order given; the others are reported by the page checks. */
async function readPages(target: string, pages: readonly string[]): Promise<PinnedFile[]> {
  const files: PinnedFile[] = [];
  const readPage = async (file: string): Promise<PinnedFile | null> => {
    const absolute = path.join(target, ...file.split('/'));
    const bytes = await readFile(absolute);
    const nativeId = frontMatterId(bytes);
    return isValidPageId(nativeId) ? { absolute, bytes, nativeId } : null;
  };
  for (let i = 0; i < pages.length; i += READ_AT_ONCE) {
    const read = await Promise.all(pages.slice(i, i + READ_AT_ONCE).map(readPage));
    for (const page of read) if (page !== null) files.push(page);
  }
  return files;
}

const SOME = 5;

/** New IDs that no complete read of the published releases vouches for: none is bound. */
function unverified(site: string, rows: readonly BindingRow[]): SourceError {
  const some = rows.slice(0, SOME).map((row) => row.page_id);
  const named = `${some.join(', ')}${rows.length > SOME ? ', …' : ''}`;
  const message =
    `site "${site}": ${rows.length} new page id(s) (${named}) cannot be reserved: the published releases could not ` +
    'be read completely from the store (or only an older copy). Make the store reachable and run again; nothing is ' +
    'bound from a remembered list. Nothing was changed.';
  return new SourceError('SOURCE_IDENTITY_UNVERIFIED', message);
}

/** One order-independent identity decision for all pinned pages; writes the bound IDs, returns the new rows. */
export async function bindPinnedPages(
  site: SourceSite,
  { folders }: PinnedPages,
  options: { state: IdentityState; verified: boolean; persistIdentity: boolean; now: () => Date },
): Promise<BindingRow[]> {
  const { state, verified, persistIdentity, now } = options;
  const requests = folders.flatMap(({ source, files }) =>
    files.map(({ nativeId }) => ({ source: source.id, nativeId })),
  );
  const { assigned, conflicts } = bindPageIds({ sources: site.sources, requests, state });
  if (conflicts.length > 0) {
    const told = conflicts.map((conflict) => `${conflict.source}: ${conflict.message}`).join('; ');
    throw new SourceError(conflicts[0].code, `${told}. Nothing was changed.`);
  }
  const rows = newBindingRows(site.id, { assigned, conflicts }, now);
  if (rows.length > 0 && persistIdentity && !verified) throw unverified(site.id, rows);
  for (const { source, files } of folders) {
    for (const { absolute, bytes, nativeId } of files) {
      const pageId = assigned.get(bindKey(source.id, nativeId))?.pageId ?? nativeId;
      if (pageId !== nativeId) await writeFile(absolute, substituteFrontMatterId(bytes, pageId));
    }
  }
  return rows;
}
