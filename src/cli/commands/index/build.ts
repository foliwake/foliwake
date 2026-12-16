// `foliwake index build <table.csv> --key <column> --out <file.fwix>` for one table, and
// `foliwake index build <input…> --dataset <file> --file <name> --out <file.fwix>` under a dataset document
// (design §9.3).
import path from 'node:path';

import { Args, Command, Flags } from '@oclif/core';

import type { CsvDelimiter } from '@foliwake/tabular-core';

import type { PlannedBuild } from '../../../tabular/index-build.js';

const MIN_MEMORY = 1_048_576;

/** The configuration of a build; `isNamed`: by --config or FOLIWAKE_CONFIG, so a suggested command names it too. */
interface ChosenConfiguration {
  configFile?: string;
  isNamed: boolean;
}

function conflictProblem(named: string, folder: string): Error {
  const message =
    `${named} is named, but this folder has ${folder}: run the build from another folder, ` +
    "or name the folder's configuration";
  return Object.assign(new Error(message), { code: 'CONFIG_CONFLICT' });
}

/**
 * The configuration of the build: --config, FOLIWAKE_CONFIG or the current folder's; undefined when there is none.
 * When one is named and the folder has another, the build stops: a named file must never replace the credentials
 * of the site it runs in.
 */
async function chosenConfiguration(configFlag: string | undefined): Promise<ChosenConfiguration> {
  const { chooseConfig, folderConfig } = await import('../../config-file.js');
  const choice = chooseConfig(configFlag, { env: process.env, announce: false });
  if (choice === null) return { isNamed: false };
  if (choice.source === 'folder') return { configFile: choice.file, isNamed: false };
  const folder = folderConfig(process.cwd());
  if (folder !== null && path.resolve(folder) !== path.resolve(choice.file)) throw conflictProblem(choice.file, folder);
  return { configFile: choice.file, isNamed: true };
}

/** Options that a suggested command repeats as they were given; --config is added apart. */
const KEPT_OPTIONS = ['delimiter', 'format', 'block-size', 'memory', 'work'] as const;

interface TableFlags {
  key: string;
  columns: string | undefined;
  given: string[];
}

interface DocumentFlags {
  dataset: string;
  file: string;
  format: 'csv' | 'jsonl' | undefined;
}

type ModeFlags = { [name in 'key' | 'columns' | keyof DocumentFlags]: string | undefined };

const delimiterOf = (flag: string): CsvDelimiter => (flag === 'tab' ? '\t' : (flag as ',' | ';'));

export default class IndexBuild extends Command {
  static description =
    'Build one indexed file (.fwix), in which a page looks up rows by a key.\n\n' +
    'From one CSV table: name the column to look rows up by with --key. All columns, or those of --columns, go into ' +
    'the file as text, and the command names them before it begins: anybody can read a published file. It stops when ' +
    'the name of a column looks personal and you did not name it in --columns; that is a hint, not a check.\n\n' +
    'From CSV or JSONL under a dataset document (--dataset and --file): only authorized columns, only public rows, ' +
    'types, groups of rows, and an accepted schema.\n\n' +
    'No credential value that the site configuration names gets into a file, when there is a configuration. Prints ' +
    'names and counts, never row values';

  static examples = [
    '<%= config.bin %> index build data/airports.csv --key code --out content/data/airports.fwix',
    '<%= config.bin %> index build trains.csv --key line,station --columns line,station,time --out trains.fwix',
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
    key: Flags.string({ description: 'for one table: the column to look rows up by, or several: country,city' }),
    columns: Flags.string({ description: 'with --key: only these columns, and the key (default: all): code,name' }),
    dataset: Flags.string({ description: 'the dataset document (tabular-dataset/1)' }),
    file: Flags.string({ description: 'the file entry of the document to build' }),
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
    delimiter: Flags.string({ description: 'CSV delimiter (--key finds it by itself)', options: [',', ';', 'tab'] }),
    config: Flags.string({ description: 'the site configuration whose credential values rows are checked against' }),
  };

  async run(): Promise<unknown> {
    const { argv, flags, metadata } = await this.parse(IndexBuild);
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
    const options: PlannedBuild = {
      inputs,
      out: flags.out,
      blockSize,
      memoryBytes,
      ...(flags.work === undefined ? {} : { workDir: flags.work }),
      ...(flags.delimiter === undefined ? {} : { delimiter: delimiterOf(flags.delimiter) }),
    };
    const { key, columns, dataset, file, config } = flags;
    const format = flags.format as 'csv' | 'jsonl' | undefined;
    this.checkMode({ key, columns, dataset, file, format });
    if (key === undefined) return this.underDocument(options, { dataset: dataset!, file: file!, format }, config);
    const isGiven = (name: string) => metadata.flags[name]?.setFromDefault !== true;
    const given = KEPT_OPTIONS.filter((name) => flags[name] !== undefined && isGiven(name));
    const words = given.flatMap((name) => [`--${name}`, flags[name]!]);
    return this.fromTable(options, { key, columns, given: words }, config);
  }

  /** One of the two ways to build, and nothing that belongs to the other. */
  private checkMode({ key, columns, dataset, file, format }: ModeFlags): void {
    if (key === undefined) {
      if (columns !== undefined) this.error('--columns goes with --key', { exit: 2 });
      if (dataset !== undefined && file !== undefined) return;
      const table = 'For one CSV table, name the column to look rows up by: --key <column>.';
      this.error(`${table} Under a dataset document: --dataset <file> and --file <name>.`, { exit: 2 });
    }
    if (dataset !== undefined || file !== undefined) {
      this.error('--key builds one table without a dataset document: leave out --dataset and --file', { exit: 2 });
    }
    if (format === 'jsonl') this.error('--key takes a CSV table; JSONL needs a dataset document', { exit: 2 });
  }

  private async underDocument(options: PlannedBuild, named: DocumentFlags, config: string | undefined) {
    const { buildIndexFile } = await import('../../../tabular/index-build.js');
    try {
      const { configFile } = await chosenConfiguration(config);
      const report = await buildIndexFile({
        ...options,
        datasetFile: named.dataset,
        fileName: named.file,
        ...(named.format === undefined ? {} : { format: named.format }),
        ...(configFile === undefined ? {} : { configFile }),
      });
      this.log(`Built ${path.resolve(options.out)}: dataset ${report.dataset}, file ${report.file}`);
      this.log(`  rows read ${report.rows}, not public ${report.notPublic}, records ${report.records}`);
      this.log(`  ${report.blocks} blocks, ${report.levels} index level(s), ${report.bytes} bytes; whole check passed`);
      this.log(`  columns: ${report.columns.join(', ')}`);
      this.log(`  schema ${report.schemaDigest}; ${report.secretCheck}`);
      this.warnOfScratch(report.scratchLeft);
      return report;
    } catch (error) {
      return this.refuse(error);
    }
  }

  private async fromTable(options: PlannedBuild, names: TableFlags, config: string | undefined) {
    const { buildTable } = await import('../../../tabular/key-build.js');
    const { countOf, publicLine, secretLine, TableProblem } = await import('../../../tabular/key-messages.js');
    const { key, columns } = names;
    try {
      const { configFile, isNamed } = await chosenConfiguration(config);
      const given = [...names.given, ...(isNamed ? ['--config', config ?? configFile!] : [])];
      const build = {
        ...options,
        key,
        program: this.program(),
        given: this.jsonEnabled() ? [...given, '--json'] : given,
        ...(columns === undefined ? {} : { columns }),
        ...(configFile === undefined ? {} : { configFile }),
      };
      const report = await buildTable(build, (what) => {
        this.log(publicLine(what.columns));
        if (what.added.length > 0) this.log(`New since the file that is there now: ${what.added.join(', ')}`);
      });
      this.log(
        `Built ${options.out}: ${countOf(report.records, 'row')}, ${report.bytes} bytes, checked. Tag: ${report.tag}`,
      );
      this.log(`Look rows up by ${report.key.join(' and ')}.`);
      this.log(secretLine(configFile, { summary: report.secretCheck }));
      this.warnOfScratch(report.scratchLeft);
      return report;
    } catch (error) {
      if (!(error instanceof TableProblem)) return this.refuse(error);
      if (this.jsonEnabled()) this.error(error.message, { exit: 1 });
      // As it is: the frame and the line breaks of an oclif error would spoil the commands to copy.
      this.logToStderr(error.message);
      return this.exit(1);
    }
  }

  /** How the person started this program, for a command to copy. */
  private program(): string {
    const { bin } = this.config;
    return process.env.npm_command === 'exec' ? `npx ${bin}` : bin;
  }

  private warnOfScratch(folders: readonly string[]): void {
    for (const left of folders) this.warn(`could not remove the scratch folder ${left}`);
  }

  private async refuse(error: unknown): Promise<never> {
    const { describeIndexError } = await import('../../../tabular/describe.js');
    const message = describeIndexError(error);
    if (message !== null) this.error(message, { exit: 1 });
    throw error;
  }
}
