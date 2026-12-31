// `foliwake drive check`: would one Google Docs lesson break a sync, and what did an edit change in it
// (src/sources/docs-migration/check.ts). Read-only: it reads the document (or a file) and the site's code folder;
// it writes only the --save file on this computer, never to Drive, a server, the store or a snapshot.
import { Flags } from '@oclif/core';

import type { CheckReport } from '../../../sources/docs-migration/check.js';
import { DirectCommand } from '../../DirectCommand.js';

export default class DriveCheck extends DirectCommand {
  static summary = 'Check one Google Docs lesson as a sync would; with a saved snapshot, show what changed';

  static description = `\
Reads one Google Docs document (--doc, with your OAuth client as the other drive commands; or --input, a \
documents.get JSON saved elsewhere) and checks it the way a sync's Google Drive reader does: the same reader code \
(@foliwake/google-drive-markdown), the site's blocks from --code, then the page pipeline, the Markdown compiled \
unchanged through the mapping a sync gives it. Every diagnostic is printed as a sync names it, code and message; \
any error rejects the whole sync, and the exit status is then 1.
What it cannot check is printed as "not checked": the source's credentials (a sync refuses a page whose text holds \
one) and, without --images, the images (each gets stand-in bytes; --images downloads them as a sync does, with \
its host, type and size checks). With --mappings and --source-path the page gets the source's rule values (path, \
fields), and an ignore rule skips it; without them it gets a stand-in path and no fields, so a rule's values and \
a page's required fields are not checked. The page is compiled alone: links to other pages, path conflicts and \
ownership are not checked. As in a sync's listing, a document with a hidden name on its path (one that starts \
with ".") is skipped, and the Drive path, with the source's subfolder (--subfolder, else "settings.subfolder" of a \
source in --mappings) before it, may be at most 1000 characters.
--save <file> writes the document as a snapshot (every temporary image URL removed): the «before» of an edit. \
--diff-against <file> checks that snapshot too and prints a unified line diff of the lesson Markdown, before → \
now, each hunk headed by its slide and block (images named by their Docs object ID), and what changed in the \
compiled page (title, description, fields, body), when both versions compile without errors.
--doc uses FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID and FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET (scope drive.file: only \
documents your OAuth client created, such as those drive to-docs uploaded), after a consent in the browser. \
Exit status 1 when an error was found, 2 for a wrong command line.`;

  static examples = [
    '<%= config.bin %> drive check --doc <document ID> --code ../site/build',
    '<%= config.bin %> drive check --doc <document ID> --code ../site/build --save before.json',
    '<%= config.bin %> drive check --doc <document ID> --code ../site/build --diff-against before.json',
    '<%= config.bin %> drive check --input now.json --code ../site/build --diff-against before.json --json',
  ];

  static flags = {
    doc: Flags.string({ description: 'the document to read now (its Drive file ID)', exactlyOne: ['doc', 'input'] }),
    input: Flags.string({
      description: 'check a documents.get JSON (or a --save snapshot) from this file instead of reading Drive',
      exactlyOne: ['doc', 'input'],
    }),
    code: Flags.string({ required: true, description: "the site's code folder (the one with components/)" }),
    save: Flags.string({ description: 'write the document read as a snapshot to this file (the «before»)' }),
    'diff-against': Flags.string({ description: 'a snapshot (--save) to compare with: prints the line diff' }),
    mappings: Flags.string({ description: "a JSON file with the source's mappings rules (a list, or the source)" }),
    'source-path': Flags.string({
      description: 'the document\'s path in the source folder, as a sync shows it ("Georgia/topic/lesson/ru")',
    }),
    'source-id': Flags.string({
      description: 'the source\'s ID in messages (default: the "id" of a source object in --mappings)',
    }),
    subfolder: Flags.string({
      description: 'the source\'s subfolder (default: "settings.subfolder" of a source object in --mappings)',
    }),
    'site-url': Flags.string({ description: "the site's address: a link to it is kept as a root path, as in sync" }),
    images: Flags.boolean({ description: "download the document's images now and check them as a sync does" }),
    json: Flags.boolean({ description: 'print the result as JSON' }),
    help: Flags.help({ char: 'h' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(DriveCheck);
    if (flags.mappings !== undefined && flags['source-path'] === undefined) {
      this.error('--mappings needs --source-path: the rules match the document by its path', { exit: 2 });
    }
    const path = await import('node:path');
    const { readFile } = await import('node:fs/promises');
    const { CheckInputError, checkDoc } = await import('../../../sources/docs-migration/check.js');
    const snapshots = await import('../../../sources/docs-migration/check-snapshot.js');
    const { loadDocument, saveSnapshot } = snapshots;
    const { doc, input } = flags;
    const now = doc === undefined ? await loadDocument(path.resolve(input ?? '')) : await this.read(doc);
    if (flags.images === true && snapshots.hasRemovedImageUrls(now)) {
      this.error('--images needs the document as Google gives it: a saved snapshot has no image URLs', { exit: 2 });
    }
    // The «before» is read first: --save may name the same file.
    const before = flags['diff-against'] === undefined ? null : await loadDocument(path.resolve(flags['diff-against']));
    if (flags.save !== undefined) await saveSnapshot(path.resolve(flags.save), now);
    const { mappings } = flags;
    const rules = mappings === undefined ? null : JSON.parse(await readFile(path.resolve(mappings), 'utf8'));
    const options = {
      codeRoot: path.resolve(flags.code),
      now,
      before,
      sourcePath: flags['source-path'] ?? null,
      rules,
      sourceId: flags['source-id'] ?? null,
      subfolder: flags.subfolder ?? null,
      siteUrl: flags['site-url'] ?? null,
      images: flags.images === true,
    };
    const report = await checkDoc(options).catch((error: unknown) => {
      if (error instanceof CheckInputError) this.error(error.message, { exit: 2 });
      throw error;
    });
    await this.print(report, flags.json === true, flags.save);
    process.exitCode = report.rejection === null ? 0 : 1;
  }

  /** The document now, read with the OAuth client of the drive commands (a consent in the browser). */
  private async read(id: string): Promise<Record<string, any>> {
    const { readDocument } = await import('../../../sources/docs-migration/google.js');
    const { tokenOf } = await import('../../../sources/docs-migration/stamp-ids.js');
    const { DEFAULT_BACKOFF, retryingFetch } = await import('../../../sources/docs-migration/bulk-drive.js');
    const log = (line: string) => this.logToStderr(line);
    const fetchImpl = retryingFetch(fetch, DEFAULT_BACKOFF, log);
    const token = tokenOf({ client: this.client(), log }, fetchImpl);
    return readDocument(await token(), id, fetchImpl);
  }

  private async print(report: CheckReport, json: boolean, saved?: string): Promise<void> {
    const { checkJson, checkLines } = await import('../../../sources/docs-migration/check-report.js');
    if (json) {
      this.log(JSON.stringify({ ...(checkJson(report) as object), saved: saved ?? null }, null, 2));
      return;
    }
    for (const line of checkLines(report)) this.log(line);
    if (saved !== undefined) this.log(`Saved the document as ${saved}.`);
  }

  private client() {
    const clientId = process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID;
    if (!clientId) {
      this.error('Set FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID (and FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET) to your OAuth client', {
        exit: 2,
      });
    }
    return { clientId, clientSecret: process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET ?? null };
  }
}
