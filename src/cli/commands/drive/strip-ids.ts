// `foliwake drive strip-ids`: the visible IDs of lesson documents uploaded by `drive to-docs` before 2026-11-20
// removed; slides then get the slug of their heading text (src/sources/docs-migration/strip-ids.ts). Local only:
// the owner's OAuth client (drive.file) and the site's code folder; it never touches a server or a site setting.
// A dry run unless --apply.
import { Command, Flags } from '@oclif/core';

export default class DriveStripIds extends Command {
  static summary = 'Remove the visible {#id} of Google Docs lessons; slides get the slug of their heading, checked';

  static description = `For each Google Docs lesson that drive to-docs uploaded before 2026-11-20: the {#id} at the end of every slide heading and the ID column of every block form are deleted (a form that holds a picture keeps the column, emptied and narrowed: deleting it would make Google re-create the picture). A slide then gets the slug of its heading text as its ID (like Adobe EDS: «Рука поднята» → ruka-podnyata), so links to its old ID stop working; each change is listed old → new. An answer whose text or place would not give it the same ID (answer IDs carry meaning) keeps it, typed at the end of its text: Налево {#left}.
Each document is first changed on a copy and compiled with the site's blocks from --code: when its page would change in anything but those slide IDs, nothing is written and the run stops. Without --apply nothing is written at all (a dry run). With --apply the same requests first run on a Drive copy of the document (in a folder "Foliwake strip-ids checks (safe to delete)" in My Drive; the copy is deleted afterwards), which is read back and checked: when Google changed the copy's page otherwise than expected, the document is not written and the run stops, naming the first line that changed and a diagnostic file (strip-ids-diagnostics/<document ID>-<time>.json beside the ledger: the requests sent and the element that differs, as Google and as the local check have it; document content only). Then each document is changed by one batchUpdate at the revision just read (a document someone edited meanwhile is refused and left as it is; run again), then read back and compiled again, and recorded in the ledger (--ledger), so a rerun skips it and never deletes an {#id} an author types later.
The documents: those a to-docs manifest records as done (--manifest), every document under a Drive folder (--folder), or one (--doc). Your OAuth client must be the one the documents were uploaded with (FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID, FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET; scope drive.file). Run --apply only once the server reads slugs (the Google Docs reader of 2026-11-21): an older one gives such slides Google's heading IDs. Exit status 1 when a page would change or changed, or a document could not be read or changed.`;

  static examples = [
    '<%= config.bin %> drive strip-ids --doc <document ID> --code ../site/build',
    '<%= config.bin %> drive strip-ids --manifest ./to-docs/manifest.json --code ../site/build',
    '<%= config.bin %> drive strip-ids --manifest ./to-docs/manifest.json --code ../site/build --apply',
  ];

  static flags = {
    manifest: Flags.string({ description: 'the manifest of a `drive to-docs --tree … --upload` run: its done documents', exactlyOne: ['manifest', 'folder', 'doc'] }),
    folder: Flags.string({ description: 'every Google Docs document under this Drive folder ID (subfolders too)', exactlyOne: ['manifest', 'folder', 'doc'] }),
    doc: Flags.string({ description: 'one document (its Drive file ID)', exactlyOne: ['manifest', 'folder', 'doc'] }),
    code: Flags.string({ required: true, description: "the site's code folder (the one with components/)" }),
    apply: Flags.boolean({ description: 'write the changes (without it: a dry run)' }),
    ledger: Flags.string({ description: 'the file that records the stripped documents (default: strip-ids.json beside --manifest, else in the current folder)' }),
    help: Flags.help({ char: 'h' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(DriveStripIds);
    const path = await import('node:path');
    const { stripIds } = await import('../../../sources/docs-migration/strip-ids.js');
    const { folderTargets, manifestTargets } = await import('../../../sources/docs-migration/stamp-targets.js');
    const { DEFAULT_BACKOFF, retryingFetch } = await import('../../../sources/docs-migration/bulk-drive.js');
    const log = (line: string) => this.log(line);
    const { manifest, folder, doc } = flags;
    const beside = manifest === undefined ? '.' : path.dirname(path.resolve(manifest));
    const report = await stripIds({
      targets: async (token, fetchImpl) => {
        if (manifest !== undefined) return manifestTargets(path.resolve(manifest));
        if (folder !== undefined) return folderTargets(await token(), folder, fetchImpl);
        return [{ id: doc ?? '', label: doc ?? '' }];
      },
      codeRoot: path.resolve(flags.code),
      apply: flags.apply === true,
      ledger: path.resolve(flags.ledger ?? path.join(beside, 'strip-ids.json')),
      client: this.client(),
      fetchImpl: retryingFetch(fetch, DEFAULT_BACKOFF, log),
      log,
    });
    const { stripSummaryLines, stripFailed } = await import('../../../sources/docs-migration/strip-report.js');
    for (const line of stripSummaryLines(report)) this.log(line);
    process.exitCode = stripFailed(report) ? 1 : 0;
  }

  private client() {
    const clientId = process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID;
    if (!clientId) this.error('Set FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID (and FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET) to your OAuth client', { exit: 2 });
    return { clientId, clientSecret: process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET ?? null };
  }
}
