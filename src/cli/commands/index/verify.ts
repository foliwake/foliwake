// `foliwake index verify <file.fwix>`: the whole check of one indexed file (spec §8.2).
import path from 'node:path';

import { Args } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class IndexVerify extends DirectCommand {
  static description =
    'Check a whole indexed file (.fwix): header, meta, every index page, every block and every payload. Prints ' +
    'counts and the key spec, never keys or values';

  static examples = ['<%= config.bin %> index verify data/stores.fwix'];

  static enableJsonFlag = true;

  static args = {
    file: Args.string({ description: 'the .fwix to check', required: true, ignoreStdin: true }),
  };

  async run(): Promise<unknown> {
    const { args } = await this.parse(IndexVerify);
    const { verifyIndexFile } = await import('../../../tabular/index-build.js');
    const { describeIndexError } = await import('../../../tabular/describe.js');
    try {
      const report = await verifyIndexFile(path.resolve(args.file));
      const { header, meta } = report;
      const key = meta.key.map((k) => `${k.name}:${k.type}`).join(', ');
      this.log(`${args.file}: valid (${meta.format}, ${meta.writer}, tag ${meta.tag})`);
      const levels = `${header.levels} index level(s)`;
      this.log(`  ${report.records} records, ${report.blocks} blocks, ${levels}, ${header.fileSize} bytes`);
      this.log(`  key ${key}; payload ${meta.payload}`);
      return { records: report.records, blocks: report.blocks, leaves: report.leaves, header, meta };
    } catch (error) {
      const message = describeIndexError(error);
      if (message !== null) this.error(message, { exit: 1 });
      throw error;
    }
  }
}
