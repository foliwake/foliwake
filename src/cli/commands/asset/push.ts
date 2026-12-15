// `foliwake asset push [folder]` (file-layer §6.3, §8.4): every data file over the pointer threshold and every
// pointer whose blob is missing is uploaded from its local copy; then a pointer is written beside each large file.
// Hashes come from the hash cache unless --verify (src/files/local/hash-cache.ts).
import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';
import { assetFlags } from '../../asset-target.js';

export default class AssetPush extends DirectCommand {
  static summary = 'Upload the large files and the missing pointed files of a folder; write their pointers';

  static description =
    'Data files larger than --assets-over (256 KiB by default) go by pointer. A file whose size, timestamps and ' +
    'inode are unchanged since it was hashed is not hashed again; --verify hashes every file. A pointer file is ' +
    'written only from bytes read again at that moment, and an upload reads what it sends: both are counted apart.';

  static examples = ['<%= config.bin %> asset push', '<%= config.bin %> asset push content --verify'];

  static enableJsonFlag = true;

  static args = { folder: Args.string({ description: 'the content folder', default: 'content' }) };

  static flags = {
    ...assetFlags,
    verify: Flags.boolean({ description: 'read and hash every file; trust no cached hash' }),
    'assets-over': Flags.integer({ description: 'files larger than this many bytes go by pointer', min: 1 }),
  };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(AssetPush);
    const { assetClientOf, assetPathOf } = await import('../../asset-target.js');
    const folder = await assetPathOf(args.folder);
    const { pushAssets, outcomeLine } = await import('../../../files/local/folder-assets.js');
    const { hashCacheTrusted, openHashCache } = await import('../../../files/local/hash-cache.js');
    const { printedStages } = await import('../../asset-stages.js');
    const onStage = printedStages((line) => this.logToStderr(line));
    const client = { ...(await assetClientOf(flags)), onStage };
    const cache = await openHashCache({ trust: hashCacheTrusted(process.env, flags.verify ?? false) });
    const options = { cache, ...(flags['assets-over'] ? { thresholdBytes: flags['assets-over'] } : {}) };
    const pushed = await pushAssets(client, folder, options).finally(() => cache.save());
    for (const outcome of pushed.outcomes) {
      if (outcome.state !== 'present' && outcome.state !== 'uploaded') this.logToStderr(outcomeLine(outcome));
    }
    for (const problem of pushed.problems) this.logToStderr(problem);
    for (const written of pushed.written) this.log(`wrote ${written}`);
    const stored = pushed.outcomes.filter((outcome) => outcome.state === 'present' || outcome.state === 'uploaded');
    const counts = `${stored.length} of ${pushed.outcomes.length} file(s) stored`;
    const reads = `${cache.bytesRead()} bytes hashed, ${pushed.reread} read again before writing pointers`;
    this.log(`${counts}; ${pushed.sent} bytes uploaded (read to send them); ${reads}.`);
    if (stored.length < pushed.outcomes.length || pushed.problems.length > 0) process.exitCode = 1;
    return { ...pushed, hashed: cache.bytesRead() };
  }
}
