// `foliwake index build <table.csv> --key <column> --out <file.fwix>`: one CSV table, no dataset document. The document
// is made here from the header line, and the same policy, builder and checks follow. What it says:
//   - every column of the table, or those of --columns, is in the file, as text: a guessed number would lose the zeros
//     of "007" and the digits of a long id;
//   - every row is public: that is what the command is for, and it names the columns before it begins;
//   - a column whose name looks personal stops the build unless the person named it in --columns.
import path from 'node:path';

import { nameProblem } from '@foliwake/indexed-file';
import {
  type AcceptedFilePlan,
  acceptedPlans,
  type CsvDelimiter,
  type DatasetDocument,
  type InputFault,
  type LeaksSecret,
  LIMITS,
  looksPersonal,
  parseDatasetDocument,
  planDataset,
  schemaDigest,
  TabularError,
} from '@foliwake/tabular-core';

import { headerFields, inputSpec } from './input-rows.js';
import {
  badHeader,
  columnMissing,
  columnOnlyHere,
  type Command,
  faultText,
  noHeader,
  noSuchColumn,
  personalColumns,
  secretInHeader,
  TableProblem,
  twoMeanings,
  twoReadings,
} from './key-messages.js';

export interface TableOptions extends Command {
  inputs: string[];
  /** The columns of --key and --columns as they were typed: names with commas between them. */
  key: string;
  columns?: string;
  delimiter?: CsvDelimiter;
  /** Whether a text holds a credential of the site; null without a configuration. */
  leaksSecret: LeaksSecret | null;
}

export interface TablePlan {
  plan: AcceptedFilePlan;
  key: string[];
  columns: string[];
  delimiter: CsvDelimiter;
}

const DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t'];

/** Names with commas between them, or one name that has a comma itself; a list that can be both is refused. */
function namesIn(flag: string, list: string, header: readonly string[]): string[] {
  const parts = list.split(',').map((name) => (header.includes(name) ? name : name.trim()));
  const names = [...new Set(parts.filter((name) => name !== ''))];
  // Whatever is left of the list, "name,name" and "name," too: the text that was typed may be one name.
  const isOneName = list.includes(',') && header.includes(list);
  if (!isOneName) return names;
  if (names.length > 0 && names.every((name) => header.includes(name))) throw twoMeanings(flag, list, names);
  return [list];
}

interface Header {
  fields: string[];
  delimiter: CsvDelimiter;
}

const keyOf = ({ key }: TableOptions, { fields }: Header): string[] => namesIn('--key', key, fields);

const hasKey = (options: TableOptions, header: Header): boolean =>
  keyOf(options, header).every((name) => header.fields.includes(name));

/**
 * Stops at a name that is a credential of the site, before any name is printed. The readings of one header line are
 * looked at together: the one with the most columns says best where it is.
 */
function checkSecretNames({ leaksSecret }: TableOptions, file: string, readings: readonly Header[]): void {
  if (leaksSecret === null) return;
  const leaking = byColumns(readings).filter(({ fields }) => fields.some(leaksSecret));
  if (leaking.length > 0) throw secretInHeader(file, leaking[0]!.fields.findIndex(leaksSecret) + 1);
}

const byColumns = (readings: readonly Header[]): Header[] =>
  readings.toSorted((a, b) => b.fields.length - a.fields.length);

const faultOf = (error: unknown): InputFault | null => (error instanceof TabularError ? error.fault : null);

/** The header line, or the fault that it cannot be read with this delimiter. */
async function tryHeader(file: string, delimiter: CsvDelimiter): Promise<Header | InputFault> {
  try {
    const fields = await headerFields(inputSpec(file, 'csv', delimiter));
    if (fields === null) throw noHeader(file);
    return { fields, delimiter };
  } catch (error) {
    const fault = faultOf(error);
    if (fault === null) throw error;
    return fault;
  }
}

async function readHeader(options: TableOptions, file: string, delimiter: CsvDelimiter): Promise<Header> {
  const header = await tryHeader(file, delimiter);
  if ('kind' in header) throw new TableProblem(faultText(header, [{ input: file, rowsBefore: 0 }], []));
  checkSecretNames(options, file, [header]);
  return header;
}

/** The header line read with each separator that it can be read with. */
async function readingsOf(file: string): Promise<Header[]> {
  const readings: Header[] = [];
  for (const delimiter of DELIMITERS) {
    const header = await tryHeader(file, delimiter);
    if (!('kind' in header)) readings.push(header);
  }
  return readings;
}

/**
 * The header line. Without --delimiter the separator is the one that gives the line the key columns, so a table that a
 * spreadsheet saved with ";" needs no option. Two separators that both do, with other columns, are for the person to
 * decide: the wrong one would publish other cells.
 */
async function findHeader(options: TableOptions): Promise<Header> {
  const [file] = options.inputs as [string];
  if (options.delimiter !== undefined) return readHeader(options, file, options.delimiter);
  const readings = await readingsOf(file);
  if (readings.length === 0) return readHeader(options, file, ',');
  checkSecretNames(options, file, readings);
  const fitting = readings.filter((header) => hasKey(options, header));
  const layouts = new Set(fitting.map(({ fields }) => JSON.stringify(fields)));
  if (layouts.size > 1) throw twoReadings(file, fitting);
  // None has the key: the separator that splits the line most shows the person the names that exist.
  return fitting[0] ?? byColumns(readings)[0]!;
}

function checkHeader(file: string, fields: readonly string[]): void {
  const empty = fields.indexOf('');
  if (empty >= 0) throw badHeader(file, `Column ${empty + 1} has no name in the header line`);
  const twice = fields.find((name, i) => fields.indexOf(name) !== i);
  if (twice !== undefined) throw badHeader(file, `Two columns have the name "${twice}"`);
}

/**
 * Every table must have the columns of the file: a missing one would be empty in each of its rows. When all columns go
 * in, a table may have no other ones either: they would be left out without a word.
 */
async function checkOtherTables(options: TableOptions, columns: string[], delimiter: CsvDelimiter): Promise<void> {
  const [first, ...others] = options.inputs as [string, ...string[]];
  for (const file of others) {
    const { fields } = await readHeader(options, file, delimiter);
    const missing = columns.filter((name) => !fields.includes(name));
    if (missing.length > 0) throw columnMissing(file, first, missing);
    const extra = fields.filter((name) => !columns.includes(name));
    if (options.columns === undefined && extra.length > 0) throw columnOnlyHere(file, first, extra);
    checkHeader(file, fields);
  }
}

/** The columns that go into the file, in the order of the table; the key is always one of them. */
function chooseColumns(options: TableOptions, { fields }: Header, key: string[]): string[] {
  const [file] = options.inputs as [string];
  if (options.columns === undefined) return fields;
  const listed = namesIn('--columns', options.columns, fields);
  const unknown = listed.filter((name) => !fields.includes(name));
  if (unknown.length > 0) throw noSuchColumn('--columns', file, unknown, fields);
  return fields.filter((name) => key.includes(name) || listed.includes(name));
}

function checkNames(file: string, columns: readonly string[]): void {
  if (columns.length > LIMITS.authorizedColumns) {
    const rule = `The table has ${columns.length} columns, and a file holds at most ${LIMITS.authorizedColumns}`;
    throw new TableProblem(`${file}: ${rule}. Name the ones that a page needs: --columns <name>,<name>.`);
  }
  const bad = columns.find((name) => nameProblem(name) !== null);
  if (bad === undefined) return;
  throw badHeader(file, `The column name ${JSON.stringify(bad)} cannot be used: ${nameProblem(bad)}`);
}

function checkPersonal(options: TableOptions, fields: readonly string[], key: string[], columns: string[]): string[] {
  const personal = columns.filter(looksPersonal);
  const named = options.columns === undefined ? [] : namesIn('--columns', options.columns, fields);
  const unnamed = personal.filter((name) => !named.includes(name));
  if (unnamed.length > 0) throw personalColumns(options, { key, columns, personal: unnamed });
  return personal;
}

/** `content/data/Air Ports.fwix` → `air-ports`: the name of the data in the file's tag. */
export function tableName(out: string): string {
  const name = path
    .basename(out, '.fwix')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '');
  return name.slice(0, 32).replace(/-$/, '') || 'table';
}

function checkPaths({ inputs, out }: TableOptions): void {
  if (inputs.includes('-')) {
    throw new TableProblem('With --key the table must be a file: its header line is read before the rows.');
  }
  // Read as CSV, its first object would be taken for names of columns and shown.
  const jsonl = inputs.find((input) => /\.(jsonl|ndjson)(\.gz)?$/i.test(input));
  if (jsonl !== undefined) {
    throw new TableProblem(`${jsonl}: --key takes a CSV table. JSONL needs a dataset document: --dataset and --file.`);
  }
  if (!out.endsWith('.fwix')) throw new TableProblem(`--out ${out}: the name of the new file must end in .fwix.`);
}

interface Document {
  name: string;
  key: string[];
  columns: string[];
  personal: string[];
}

function documentOf({ name, key, columns, personal }: Document, acceptedSchema?: string): DatasetDocument {
  const dataset = {
    name,
    columns: columns.map((column) => ({ name: column, type: 'string', required: key.includes(column) })),
    public: { acknowledge: `every row of ${name} is public` },
    ...(personal.length === 0 ? {} : { acknowledgePersonal: personal }),
    ...(acceptedSchema === undefined ? {} : { acceptedSchema }),
    files: [{ name, key, tag: `${name}/1` }],
  };
  return parseDatasetDocument(JSON.stringify({ datasets: [dataset] }));
}

/** The plan under the policy. The schema is accepted as it is: the person sees its columns before the build begins. */
function acceptedPlan(document: Document): AcceptedFilePlan {
  const dataset = documentOf(document).datasets[0]!;
  const digest = schemaDigest(dataset, planDataset(dataset));
  return acceptedPlans(documentOf(document, digest).datasets[0]!)[0]!;
}

/** Reads the header line of each table and decides what goes into the file; no row is read. */
export async function planTable(options: TableOptions): Promise<TablePlan> {
  checkPaths(options);
  const [file] = options.inputs as [string];
  const header = await findHeader(options);
  const { fields, delimiter } = header;
  const key = keyOf(options, header);
  const unknown = key.filter((name) => !fields.includes(name));
  if (key.length === 0 || unknown.length > 0) throw noSuchColumn('--key', file, unknown, fields);
  checkHeader(file, fields);
  const columns = chooseColumns(options, header, key);
  checkNames(file, columns);
  const personal = checkPersonal(options, fields, key, columns);
  await checkOtherTables(options, columns, delimiter);
  const plan = acceptedPlan({ name: tableName(options.out), key, columns, personal });
  return { plan, key, columns, delimiter };
}
