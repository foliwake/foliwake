// `foliwake drive to-docs`: one Markdown lesson of a local Google Drive folder moved to a Google Docs document of
// the same name, checked to compile to the same page first (src/sources/docs-migration/to-docs.ts). Local only:
// it reads the lesson from the Drive for desktop folder and the blocks from the site's code folder; with
// --upload it uses the owner's OAuth client (drive.file); it never touches a server or a site setting.
import path from 'node:path';

import { Command, Flags, type Interfaces } from '@oclif/core';

export default class DriveToDocs extends Command {
  static summary = 'Move a Markdown lesson of a Drive folder to a Google Docs document (same page), checked first';

  static description = `Writes the lesson in the block-table convention of Google Docs lessons and checks that the document compiles to the same page (body, title, description) as the Markdown file, with the site's blocks from --code. Without --upload nothing leaves this computer: the Word file is written to --out for inspection (a dry run).
--upload --folder <ID> uploads it into the lesson's Drive folder as a Google Docs document named like the file ("ru"), with your OAuth client (FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID, FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET; a "Desktop app" client; scope drive.file: the tool sees only the files it creates), reads it back and checks it again.
--tree <dir> moves every page of a folder in one language (--lang) into a NEW Drive folder tree: the files the source's rules (--mappings) publish in that language are written as Word files under --out, mirroring the folders, and checked; with --upload --to <ID of the new root> the folders are mirrored there (a folder named like --tree, then the same folder names) and each document is uploaded, read back and checked again. A manifest (--manifest, default <out>/manifest.json) records each lesson, so a rerun skips what is done and retries the rest. The source tree is never changed; there is no --commit in this mode. --path-prefix /v2 makes the new tree a second source beside the old one: its rules put every page under /v2, and <out>/<source-id>.source.json and .mappings.json are written with the commands that add it (the old source and its pages stay as they are).
--doc <ID> --replace-content writes the lesson into that EXISTING document in place: the same Drive file ID, so the same page, and its version history kept (use it to edit a Docs lesson through its Markdown, e.g. one exported with drive check). The local check runs first; then the document's current page is compared with the Markdown's and every difference printed: what the write changes (the same page: nothing is written). It is refused when the document has open suggestions, more than one tab, or a page that does not compile, or is at another revision than --if-revision (the revision a dry run with --doc alone printed), or changed since this run checked it. The Word file is then written with Drive files.update and the document read back: its page must equal the Markdown's, else the differences are listed and the exit status is 1 (Drive's version history has the earlier version). Comment anchors may detach (the commented text is replaced), and named ranges are not kept. With your OAuth client (drive.file: documents it created).
--commit --archive <dir> then moves the Markdown file out of the source folder, so the next sync lets the document take over the page (SOURCE_PAGE_REPLACED: same page ID, address and history). A slide's ID is the slug of its heading text in the document (a heading whose ID changes is only noted); an answer whose text or place would not give it its ID gets it typed at the end of its text ({#left}); --stamp-ids writes no ID and keeps the lesson's IDs as invisible named ranges instead, as before 2026-11-21. Every difference is listed; pictures Google re-encoded are compared by their pixels (the same picture is a note, not a difference; --save-images <dir> writes the document's pictures to look at). A difference stops the run unless --accept-diff. Exit status 1 when the lesson cannot move or the pages differ.`;

  static examples = [
    '<%= config.bin %> drive to-docs --file "<Drive>/Lessons/<topic>/<lesson>/lesson/ru.md" --code ../site/build',
    '<%= config.bin %> drive to-docs --file …/lesson/ru.md --code ../site/build --upload --folder <lesson/ folder ID>',
    '<%= config.bin %> drive to-docs --file …/lesson/ru.md --code ../site/build --doc <document ID> --commit --archive "<Drive>/Lessons/archive/<lesson>/lesson"',
    '<%= config.bin %> drive to-docs --file ./ru.md --code ../site/build --doc <document ID>',
    '<%= config.bin %> drive to-docs --file ./ru.md --code ../site/build --doc <document ID> --replace-content'
      + ' --if-revision <revision>',
    '<%= config.bin %> drive to-docs --tree "<Drive>/Lessons/Georgia" --mappings rules.json --code ../site/build --lang ru --out ./to-docs --path-prefix /v2 --site-url https://lessons.example.org',
    '<%= config.bin %> drive to-docs --tree "<Drive>/Lessons/Georgia" --mappings rules.json --code ../site/build --lang ru --out ./to-docs --path-prefix /v2 --site-url https://lessons.example.org --upload --to <new root folder ID>',
  ];

  static flags = {
    file: Flags.string({ description: 'the Markdown lesson in the local Drive folder (…/lesson/ru.md)', exactlyOne: ['file', 'tree'] }),
    tree: Flags.string({ description: "every page of this local Drive folder (the source's folder, e.g. …/Lessons/Georgia) in --lang", exactlyOne: ['file', 'tree'] }),
    lang: Flags.string({ description: 'with --tree: the language whose pages move (the rules\' "lang" value)', default: 'ru' }),
    include: Flags.string({ description: 'with --tree: the kinds that move, comma-separated (the rules\' "kind"; a page without one is "lesson"); default: all' }),
    mappings: Flags.string({ description: "with --tree: a JSON file with the source's mappings rules (a list, or the source object)" }),
    to: Flags.string({ description: 'with --tree --upload: the Drive folder ID of the new root' }),
    subfolder: Flags.string({ description: 'with --tree --upload: the folder created under --to that mirrors --tree (default: the name of --tree; "" for --to itself)' }),
    manifest: Flags.string({ description: 'with --tree --upload: the manifest file (default: <out>/manifest.json)' }),
    'path-prefix': Flags.string({ description: 'with --tree: the new tree is a second source with every page path under this prefix (e.g. /v2); its source and rules are written to --out' }),
    'source-id': Flags.string({ description: 'with --path-prefix: the second source\'s ID (default: lessons-docs)' }),
    'site-url': Flags.string({ description: "the site's address (e.g. https://lessons.example.org): a link to a page of the site (/lessons/x) is written under it and read back as /lessons/x" }),
    code: Flags.string({ required: true, description: "the site's code folder (the one with components/)" }),
    out: Flags.string({ description: 'where the Word file is written (default: ./<name>.docx); with --tree, the folder for the Word files (default: ./to-docs)' }),
    upload: Flags.boolean({ description: 'upload the Word file as a Google Docs document and check the real document' }),
    folder: Flags.string({ description: "with --upload: the Drive folder ID of the lesson's lesson/ folder" }),
    doc: Flags.string({ description: 'check a document this tool uploaded before (its Drive file ID) instead of uploading again' }),
    'replace-content': Flags.boolean({
      description: 'with --doc: write the lesson into that existing document in place (same file ID), checked first',
    }),
    'if-revision': Flags.string({
      description: 'with --replace-content: write only if the document is still at this revision (a dry run prints it)',
    }),
    'stamp-ids': Flags.boolean({ description: "keep the lesson's slide and answer IDs as invisible named ranges (default: slides get the slug of their heading, answers that need it a typed {#id})" }),
    'accept-diff': Flags.boolean({ description: 'go on although the pages differ (the differences are listed)' }),
    'save-images': Flags.string({ description: "with --upload or --doc: write the document's pictures, as Google serves them, to this folder" }),
    commit: Flags.boolean({ description: 'after a passed check, move the Markdown file to --archive' }),
    archive: Flags.string({ description: 'with --commit: a folder outside the source folder for the Markdown file' }),
    help: Flags.help({ char: 'h' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(DriveToDocs);
    if (flags.tree !== undefined) return this.runTree(flags);
    const treeOnly = [flags.mappings, flags.to, flags.include, flags.subfolder, flags.manifest, flags['path-prefix'], flags['source-id']];
    if (treeOnly.some((v) => v !== undefined)) this.error('--mappings, --to, --include, --subfolder, --manifest, --path-prefix and --source-id go with --tree', { exit: 2 });
    // An absent boolean flag is undefined, not false: compare presence on both sides.
    const committing = flags.commit === true;
    if (committing !== (flags.archive !== undefined)) this.error('--commit and --archive go together', { exit: 2 });
    if (flags.commit && !flags.upload && !flags.doc) this.error('--commit needs a checked document: --upload or --doc', { exit: 2 });
    if (flags.upload && !flags.folder) this.error('--upload needs --folder <Drive folder ID>', { exit: 2 });
    this.checkReplaceFlags(flags);
    const file = path.resolve(flags.file ?? '');
    const remote = flags.upload || flags.doc !== undefined;
    const { toDocs } = await import('../../../sources/docs-migration/to-docs.js');
    const report = await toDocs({
      file,
      codeRoot: path.resolve(flags.code),
      out: path.resolve(flags.out ?? `${path.basename(file, '.md')}.docx`),
      upload: remote ? { folderId: flags.folder ?? '', client: this.client() } : null,
      siteUrl: this.siteUrl(flags['site-url']),
      documentId: flags.doc ?? null,
      replaceContent: flags['replace-content'] === true,
      ifRevision: flags['if-revision'] ?? null,
      acceptDiff: flags['accept-diff'],
      stampIds: flags['stamp-ids'] === true,
      saveImages: flags['save-images'] ? path.resolve(flags['save-images']) : null,
      archive: flags.commit && flags.archive ? path.resolve(flags.archive) : null,
      log: (line) => this.log(line),
    });
    const { reportLines } = await import('../../../sources/docs-migration/report.js');
    for (const line of reportLines(report)) this.log(line);
    const different = report.local.length > 0 || (report.remote?.length ?? 0) > 0;
    process.exitCode = report.problems.length > 0 || (different && !flags['accept-diff']) ? 1 : 0;
  }

  /** --replace-content writes one checked document: --doc, and none of the flags of an upload or a move. */
  private checkReplaceFlags(flags: Interfaces.InferredFlags<typeof DriveToDocs.flags>): void {
    const replacing = flags['replace-content'] === true;
    if (!replacing) {
      if (flags['if-revision'] !== undefined) this.error('--if-revision goes with --replace-content', { exit: 2 });
      return;
    }
    if (flags.doc === undefined) this.error('--replace-content needs --doc <document ID>', { exit: 2 });
    const others = [flags.upload, flags.commit, flags['stamp-ids'], flags['accept-diff']];
    if (others.some((v) => v === true)) {
      this.error('--replace-content takes no --upload, --commit, --stamp-ids or --accept-diff', { exit: 2 });
    }
  }

  /** --tree: every page of the folder in one language (src/sources/docs-migration/bulk.ts). */
  private async runTree(flags: Interfaces.InferredFlags<typeof DriveToDocs.flags>): Promise<void> {
    const replacing = [flags['replace-content'], flags['if-revision']];
    const oneLesson = [flags.commit, flags.archive, flags.doc, flags.folder, flags['accept-diff'], ...replacing];
    if (oneLesson.some((v) => v !== undefined && v !== false)) {
      const flagsOfOne = '--commit, --archive, --doc, --folder, --replace-content, --if-revision and --accept-diff';
      this.error(`--tree moves into a new folder tree: ${flagsOfOne} do not apply`, { exit: 2 });
    }
    if (!flags.mappings) this.error("--tree needs --mappings <file>: the source's mappings rules", { exit: 2 });
    if (flags.upload && !flags.to) this.error('--tree --upload needs --to <Drive folder ID of the new root>', { exit: 2 });
    if (!flags.upload && flags.to) this.error('--to goes with --upload', { exit: 2 });
    const tree = path.resolve(flags.tree ?? '');
    const docsSource = await this.docsSource(flags, tree);
    const siteUrl = this.siteUrl(flags['site-url']);
    const out = path.resolve(flags.out ?? 'to-docs');
    const { readFile } = await import('node:fs/promises');
    const rules: unknown = JSON.parse(await readFile(path.resolve(flags.mappings ?? ''), 'utf8'));
    const upload = flags.upload
      ? { to: flags.to ?? '', subfolder: flags.subfolder ?? path.basename(tree), client: this.client(), manifest: path.resolve(flags.manifest ?? path.join(out, 'manifest.json')) }
      : null;
    const { bulkToDocs } = await import('../../../sources/docs-migration/bulk.js');
    const kinds = flags.include ? String(flags.include).split(',').map((k) => k.trim()).filter(Boolean) : null;
    const codeRoot = path.resolve(flags.code);
    const stampIds = flags['stamp-ids'] === true;
    const report = await bulkToDocs({ tree, codeRoot, lang: flags.lang, kinds, rules, out, upload, docsSource, siteUrl, stampIds, log: (line) => this.log(line) });
    const { bulkFailed, bulkSummaryLines } = await import('../../../sources/docs-migration/bulk-report.js');
    for (const line of bulkSummaryLines(report)) this.log(line);
    process.exitCode = bulkFailed(report) ? 1 : 0;
  }

  /** --path-prefix: the second source the new tree becomes (its folder below the new root: --subfolder, else --tree's name). */
  private async docsSource(flags: Interfaces.InferredFlags<typeof DriveToDocs.flags>, tree: string) {
    const prefix = flags['path-prefix'];
    if (prefix === undefined) {
      if (flags['source-id'] !== undefined) this.error('--source-id goes with --path-prefix', { exit: 2 });
      return null;
    }
    const { prefixProblem } = await import('../../../sources/docs-migration/bulk-source.js');
    const problem = prefixProblem(prefix);
    if (problem !== null) this.error(problem, { exit: 2 });
    const id = flags['source-id'] ?? 'lessons-docs';
    return { id, prefix, subfolder: flags.subfolder ?? path.basename(tree) };
  }

  /** --site-url: an http(s) address (its origin is used); undefined: none. */
  private siteUrl(value: string | undefined): string | null {
    if (value === undefined) return null;
    const url = URL.canParse(value) ? new URL(value) : null;
    if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) this.error(`--site-url ${value}: an http(s) address such as https://lessons.example.org`, { exit: 2 });
    return url.origin;
  }

  private client() {
    const clientId = process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID;
    if (!clientId) this.error('Set FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID (and FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET) to your OAuth client', { exit: 2 });
    return { clientId, clientSecret: process.env.FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET ?? null };
  }
}
