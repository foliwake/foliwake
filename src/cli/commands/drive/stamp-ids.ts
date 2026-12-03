// `foliwake drive stamp-ids`: the IDs of lesson documents uploaded by `drive to-docs` before 2026-11-20 made
// invisible (src/sources/docs-migration/stamp-ids.ts). Local only: the owner's OAuth client (drive.file) and the
// site's code folder; it never touches a server or a site setting. A dry run unless --apply.
import { Command, Flags } from '@oclif/core';

export default class DriveStampIds extends Command {
  static summary = 'Make the {#id} of Google Docs lessons invisible (named ranges), checked to keep each page the same';

  static description = `For each Google Docs lesson that drive to-docs uploaded before the IDs became invisible (2026-11-20): every {#id} it shows — at the end of a slide heading, in the ID cell of an answer row — becomes a named range on that heading or answer (the reader takes the ID from it), the visible text is deleted, and the emptied ID column of each block form is deleted (--keep-id-column: left empty).
Each document is first changed on a copy and compiled with the site's blocks from --code: when its page would change, nothing is written and the run stops. Without --apply nothing is written at all (a dry run): each document's counts are printed. With --apply each document is changed by one batchUpdate at the revision just read (a document someone edited meanwhile is refused and left as it is; run again), then read back and compiled again.
The documents: those a to-docs manifest records as done (--manifest), every document under a Drive folder (--folder), or one (--doc). Your OAuth client must be the one the documents were uploaded with (FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID, FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET; scope drive.file: the tool reaches only the files it created). A rerun is safe: a document without visible IDs has nothing to do.
Run --apply only once the server reads invisible IDs (the engine with the Google Docs reader of 2026-11-20): an older reader gives such slides Google's heading IDs. Exit status 1 when a page would change or changed, or a document could not be read or changed.`;

  static examples = [
    '<%= config.bin %> drive stamp-ids --doc <document ID> --code ../site/build',
    '<%= config.bin %> drive stamp-ids --manifest ./to-docs/manifest.json --code ../site/build',
    '<%= config.bin %> drive stamp-ids --manifest ./to-docs/manifest.json --code ../site/build --apply',
  ];

  static flags = {
    manifest: Flags.string({ description: 'the manifest of a `drive to-docs --tree … --upload` run: its done documents', exactlyOne: ['manifest', 'folder', 'doc'] }),
    folder: Flags.string({ description: 'every Google Docs document under this Drive folder ID (subfolders too)', exactlyOne: ['manifest', 'folder', 'doc'] }),
    doc: Flags.string({ description: 'one document (its Drive file ID)', exactlyOne: ['manifest', 'folder', 'doc'] }),
    code: Flags.string({ required: true, description: "the site's code folder (the one with components/)" }),
    apply: Flags.boolean({ description: 'write the changes (without it: a dry run)' }),
    'keep-id-column': Flags.boolean({ description: 'empty the ID cells of answer rows but keep the column' }),
    help: Flags.help({ char: 'h' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(DriveStampIds);
    const path = await import('node:path');
    const { stampIds } = await import('../../../sources/docs-migration/stamp-ids.js');
    const { folderTargets, manifestTargets } = await import('../../../sources/docs-migration/stamp-targets.js');
    const { DEFAULT_BACKOFF, retryingFetch } = await import('../../../sources/docs-migration/bulk-drive.js');
    const log = (line: string) => this.log(line);
    const { manifest, folder, doc } = flags;
    const report = await stampIds({
      targets: async (token, fetchImpl) => {
        if (manifest !== undefined) return manifestTargets(path.resolve(manifest));
        if (folder !== undefined) return folderTargets(await token(), folder, fetchImpl);
        return [{ id: doc ?? '', label: doc ?? '' }];
      },
      codeRoot: path.resolve(flags.code),
      apply: flags.apply === true,
      keepIdColumn: flags['keep-id-column'] === true,
      client: this.client(),
      fetchImpl: retryingFetch(fetch, DEFAULT_BACKOFF, log),
      log,
    });
    const { stampSummaryLines, stampFailed } = await import('../../../sources/docs-migration/stamp-report.js');
    for (const line of stampSummaryLines(report)) this.log(line);
    process.exitCode = stampFailed(report) ? 1 : 0;
  }

  private client() {
    const clientId = process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID;
    if (!clientId) this.error('Set FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID (and FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET) to your OAuth client', { exit: 2 });
    return { clientId, clientSecret: process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET ?? null };
  }
}
