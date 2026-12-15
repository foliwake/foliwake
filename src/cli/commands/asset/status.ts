// `foliwake asset status [folder]` (file-layer §6.3): every pointer of the folder: what the site's store has (present,
// missing, refused; a large file also: being checked, or stored and not accepted), whether the user's cache holds it,
// and whether a page of the folder links it. Asks the server with a `check` batch, which begins no upload.
import { Args } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';
import { assetFlags } from '../../asset-target.js';

export default class AssetStatus extends DirectCommand {
  static summary = 'The pointers of a folder: stored, missing, refused or not accepted yet; cached locally; unused';

  static examples = ['<%= config.bin %> asset status'];

  static enableJsonFlag = true;

  static args = { folder: Args.string({ description: 'the content folder', default: 'content' }) };

  static flags = { ...assetFlags };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(AssetStatus);
    const { assetClientOf, assetPathOf } = await import('../../asset-target.js');
    const folder = await assetPathOf(args.folder);
    const { assetStatus } = await import('../../../files/local/assets.js');
    const report = await assetStatus(await assetClientOf(flags), folder);
    for (const state of report.states) {
      const notes = [state.cached ? 'cached locally' : null, state.unused ? 'unused' : null].filter(Boolean);
      const store = state.code ? `${state.store} (${state.code})` : state.store;
      this.log(`${state.path}: ${store}${notes.length > 0 ? `; ${notes.join(', ')}` : ''}`);
    }
    for (const problem of report.problems) this.logToStderr(problem);
    if (report.problems.length > 0) process.exitCode = 1;
    if (report.states.length === 0) this.log('No pointers in this folder.');
    return report;
  }
}
