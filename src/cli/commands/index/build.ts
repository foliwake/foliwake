// `foliwake index build <input…> --dataset <file> --file <name> --out <file.fwix>` (design §9.3).
import path from 'node:path';

import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

const MIN_MEMORY = 1_048_576;

function conflictProblem(named: string, folder: string): Error {
  const message =
    `${named} is named, but this folder has ${folder}: run the build from another folder, ` +
    "or name the folder's configuration";
  return Object.assign(new Error(message), { code: 'CONFIG_CONFLICT' });
}

/**
 * The configuration of the build: --config, FOLIWAKE_CONFIG or the current folder's; undefined when there is none.
 * When one is named and the folder has another, the build stops: a named file must never replace the credentials
 * of the site it runs in. The default of the server image is not a named one (chooseOptionalConfig).
 */
async function chosenConfiguration(configFlag: string | undefined): Promise<string | undefined> {
  const { chooseOptionalConfig, folderConfig } = await import('../../config-file.js');
  const choice = chooseOptionalConfig(configFlag);
  if (choice === null) return undefined;
  if (choice.source === 'folder' || choice.source === 'default') return choice.file;
  const folder = folderConfig(process.cwd());
  if (folder !== null && path.resolve(folder) !== path.resolve(choice.file)) throw conflictProblem(choice.file, folder);
  return choice.file;
}

export default class IndexBuild extends DirectCommand {
  static description =
    'Build one indexed file (.fwix) from CSV or JSONL rows, under the public-projection policy of a dataset ' +
    'document: only authorized columns, only public rows, an accepted schema, and no credential value that the ' +
    'site configuration names (when there is one; otherwise it says "no secret check"). Prints names and counts, ' +
    'never row values';

  static examples = [
    '<%= config.bin %> index build stores.csv --dataset stores.dataset.json --file stores --out data/stores.fwix',
    '<%= config.bin %> index build part-1.jsonl.gz part-2.jsonl.gz --dataset d.json --file openings --out o.fwix',
  ];

  static strict = false;

  static args = {
    input: Args.string({
      description: 'a CSV or JSONL file (also .gz), or - for standard input; more may follow',
      ignoreStdin: true,
    }),
  };

  static enableJsonFlag = true;

  static flags = {
    dataset: Flags.string({ description: 'the dataset document (tabular-dataset/1)', required: true }),
    file: Flags.string({ description: 'the file entry of the document to build', required: true }),
    out: Flags.string({
      description: 'the .fwix to write (replaced only after the whole check passes)',
      required: true,
    }),
    'block-size': Flags.string({ description: 'uncompressed block size: 4k to 1m, a power of two', default: '16k' }),
    memory: Flags.string({
      description:
        'the sort buffer capacity, at least 1m; growing, sorting and merging add short-lived copies ' +
        'and small buffers (see the limitations)',
      default: '256m',
    }),
    work: Flags.string({ description: 'the folder for a private work folder (default: the system temp folder)' }),
    format: Flags.string({ description: 'input format when the names do not tell', options: ['csv', 'jsonl'] }),
    delimiter: Flags.string({ description: 'CSV delimiter', options: [',', ';', 'tab'] }),
    config: Flags.string({ description: 'the site configuration whose credential values rows are checked against' }),
  };

  async run(): Promise<unknown> {
    const { argv, flags } = await this.parse(IndexBuild);
    const inputs = argv as string[];
    if (inputs.length === 0) this.error('name at least one input file (or - for standard input)', { exit: 2 });
    const { parseSize } = await import('../../../tabular/sizes.js');
    const blockSize = parseSize(flags['block-size']);
    const memoryBytes = parseSize(flags.memory);
    const power = blockSize !== null && (blockSize & (blockSize - 1)) === 0;
    if (blockSize === null || !power || blockSize < 4096 || blockSize > 1_048_576) {
      this.error('--block-size is a power of two from 4k to 1m', { exit: 2 });
    }
    if (memoryBytes === null || memoryBytes < MIN_MEMORY) this.error('--memory is a size of at least 1m', { exit: 2 });
    const { buildIndexFile } = await import('../../../tabular/index-build.js');
    const { describeIndexError } = await import('../../../tabular/describe.js');
    try {
      const configFile = await chosenConfiguration(flags.config);
      const report = await buildIndexFile({
        inputs,
        datasetFile: flags.dataset,
        fileName: flags.file,
        out: flags.out,
        blockSize,
        memoryBytes,
        ...(flags.work === undefined ? {} : { workDir: flags.work }),
        ...(flags.format === undefined ? {} : { format: flags.format as 'csv' | 'jsonl' }),
        ...(flags.delimiter === undefined
          ? {}
          : { delimiter: flags.delimiter === 'tab' ? '\t' : (flags.delimiter as ',' | ';') }),
        ...(configFile === undefined ? {} : { configFile }),
      });
      this.log(`Built ${path.resolve(flags.out)}: dataset ${report.dataset}, file ${report.file}`);
      this.log(`  rows read ${report.rows}, not public ${report.notPublic}, records ${report.records}`);
      this.log(`  ${report.blocks} blocks, ${report.levels} index level(s), ${report.bytes} bytes; whole check passed`);
      this.log(`  columns: ${report.columns.join(', ')}`);
      this.log(`  schema ${report.schemaDigest}; ${report.secretCheck}`);
      for (const left of report.scratchLeft) this.warn(`could not remove the scratch folder ${left}`);
      return report;
    } catch (error) {
      const message = describeIndexError(error);
      if (message !== null) this.error(message, { exit: 1 });
      throw error;
    }
  }
}
