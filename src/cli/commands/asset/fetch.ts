// `foliwake asset fetch [folder]` (file-layer §6.3): the bytes of every pointer of the folder (or one `--file`) into
// the user's cache, checked by SHA-256; with --beside also written beside the pointer (and ignored in git).
import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';
import { assetFlags } from '../../asset-target.js';

// The file itself may not be there yet, so its place is that of its pointer.
async function pointedFile(file: string, placeOf: (target: string) => Promise<string>): Promise<string> {
  const { pointedPathOf, pointerPathOf } = await import('../../../files/pointer.js');
  return pointedPathOf(await placeOf(pointerPathOf(file)));
}

export default class AssetFetch extends DirectCommand {
  static summary = "Download the files a folder's pointers stand for into the local cache";

  static examples = ['<%= config.bin %> asset fetch', '<%= config.bin %> asset fetch --file content/a.mp3 --beside'];

  static enableJsonFlag = true;

  static args = { folder: Args.string({ description: 'the content folder', default: 'content' }) };

  static flags = {
    ...assetFlags,
    file: Flags.string({ description: 'only the pointer of this file (the path without .ptr)' }),
    beside: Flags.boolean({ description: 'also write each file beside its pointer (never over an existing file)' }),
  };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(AssetFetch);
    const { assetClientOf, assetPathOf } = await import('../../asset-target.js');
    const folder = await assetPathOf(args.folder);
    const { fetchAssets } = await import('../../../files/local/assets.js');
    const only = flags.file === undefined ? {} : { only: await pointedFile(flags.file, assetPathOf) };
    const options = { beside: flags.beside ?? false, ...only };
    const report = await fetchAssets(await assetClientOf(flags), folder, options);
    for (const one of report.fetched) {
      const how = one.downloaded ? 'downloaded' : 'already cached';
      this.log(`${one.path}: ${how}${one.beside ? ', written beside its pointer' : ''}`);
    }
    for (const problem of report.problems) this.logToStderr(problem);
    if (report.problems.length > 0) process.exitCode = 1;
    return report;
  }
}
