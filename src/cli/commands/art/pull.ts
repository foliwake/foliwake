// `foliwake art pull`: a local copy of the Drive art folder of a git-markdown source
// (src/sources/art-pull.ts). Reads Drive only; writes only inside the target folder.
import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class ArtPull extends DirectCommand {
  static summary = 'Copy the Drive art folder of a git-markdown source into a local folder (only changed files)';

  static description = `\
For a git-markdown source with "driveImages" (lesson text in Git, images in a Google Drive folder): copies the \
pictures a sync would read into your working copy, so \`foliwake dev\`, \`page check\` and Markdown editors show \
them. Run it in the source's pages folder of your Git working copy (or name it with --root):
- art keys (\`![alt](art:<key>)\`): every variant of every key of the art manifests (the shared library in the \
Drive art folder and the repository's own manifest in --root) goes to "<root>/_art/<variant>/<key>.<ext>", where \
the engine resolves a key by the page's country, else "default"; --country limits it to the default pictures and \
those countries;
- relative paths below the prefix: the whole Drive art folder goes to "<root>/<prefix>" (e.g. ./art), or --to.
Both folders belong in .gitignore. It uses the source's settings and credentials from the project configuration \
(the credential variables must be set in this environment) with the read-only Drive scope, and checks every \
download against Drive's checksum or the manifest's. A second run downloads only files whose Drive ID or checksum \
changed; the record of what it wrote is ".foliwake-art.json" in each folder. A file that is no longer in Drive is \
removed only when this command wrote it and it is unchanged on disk; nothing outside the two folders is touched, \
and a file changed locally is kept and reported. Shortcuts, Google files, other file types, hidden or unsafe names, \
duplicate names and keys that cannot be resolved are skipped and listed, as a sync would refuse them. Exit status \
1 when a file could not be downloaded.`;

  static examples = [
    '<%= config.bin %> art pull --source lessons',
    '<%= config.bin %> art pull --source lessons --root ../site-lessons --country ge',
  ];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.siteFlags,
    source: Flags.string({ required: true, description: 'the git-markdown source with "driveImages"' }),
    root: Flags.string({ description: "the source's pages folder in your working copy (default: this folder)" }),
    to: Flags.string({ description: 'the folder of the path mirror (default: <root>/<prefix>, e.g. ./art)' }),
    country: Flags.string({
      description: "art keys: only the default pictures and this country's overrides (repeatable; default: all)",
      multiple: true,
    }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(ArtPull);
    const path = await import('node:path');
    const { loadProject } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    const { loadRegistry } = await import('../../../sources/registry.js');
    const { credentialProviderFor } = await import('../../../credentials/provider.js');
    const { ArtPullError, pullArt } = await import('../../../sources/art-pull.js');
    const site = chooseSite(await loadProject(flags.config), flags.site);
    const registry = await loadRegistry({ env: process.env });
    const options = {
      registry,
      credentials: credentialProviderFor(process.env),
      root: path.resolve(flags.root ?? '.'),
      to: flags.to === undefined ? null : path.resolve(flags.to),
      countries: flags.country ?? null,
    };
    const report = await pullArt(site, flags.source, options).catch((error: unknown) => {
      if (error instanceof ArtPullError) this.error(`${error.code}: ${error.message}`, { exit: 1 });
      throw error;
    });
    this.print(report);
    this.print(report.keys);
    if (report.failed.length + report.keys.failed.length > 0) process.exitCode = 1;
    return report;
  }

  private print(report: import('../../../sources/art-pull.js').ArtPullReport): void {
    for (const file of report.downloaded) this.log(`downloaded ${file}`);
    for (const file of report.removed) this.log(`removed    ${file}`);
    for (const file of report.keptLocal) this.log(`kept       ${file} (changed on this computer)`);
    for (const skip of report.skipped) this.log(`skipped    ${skip.path}: ${skip.reason}`);
    for (const fail of report.failed) this.log(`failed     ${fail.path}: ${fail.code} ${fail.message}`);
    const counts = [
      `${report.listed} image(s) in Drive`,
      `${report.downloaded.length} downloaded`,
      `${report.unchanged} unchanged`,
      `${report.removed.length} removed`,
      `${report.skipped.length} skipped`,
      `${report.failed.length} failed`,
    ];
    if (report.listed + report.removed.length + report.skipped.length > 0) {
      this.log(`${report.target}: ${counts.join(', ')}.`);
    }
  }
}
