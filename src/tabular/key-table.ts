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
  faultText,
  headersDiffer,
  noHeader,
  noSuchColumn,
  personalColumns,
  TableProblem,
} from './key-messages.js';

export interface TableOptions {
  inputs: string[];
  out: string;
  /** The columns of --key and --columns as they were typed: names with commas between them. */
  key: string;
  columns?: string;
  delimiter?: CsvDelimiter;
  /** How the person starts this program, for commands to copy: `foliwake`, `npx foliwake`. */
  program: string;
}

export interface TablePlan {
  plan: AcceptedFilePlan;
  key: string[];
  columns: string[];
  delimiter: CsvDelimiter;
}

const DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t'];

/** Names with commas between them, or one name that has a comma itself. */
function namesIn(list: string, header: readonly string[]): string[] {
  if (header.includes(list)) return [list];
  const names = list.split(',').map((name) => name.trim());
  return [...new Set(names.filter((name) => name !== ''))];
}

interface Header {
  fields: string[];
  delimiter: CsvDelimiter;
}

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

async function readHeader(file: string, delimiter: CsvDelimiter): Promise<Header> {
  const header = await tryHeader(file, delimiter);
  if ('kind' in header) throw new TableProblem(faultText(header, [{ input: file, rowsBefore: 0 }], []));
  return header;
}

/**
 * The header line. Without --delimiter the separator is the one that gives the line the key columns, so a table that a
 * spreadsheet saved with ";" needs no option, and nothing is guessed: the person named the columns.
 */
async function findHeader({ inputs, key, delimiter }: TableOptions): Promise<Header> {
  const [file] = inputs as [string];
  if (delimiter !== undefined) return readHeader(file, delimiter);
  const found: Header[] = [];
  for (const each of DELIMITERS) {
    const header = await tryHeader(file, each);
    if ('kind' in header) continue;
    if (namesIn(key, header.fields).every((name) => header.fields.includes(name))) return header;
    found.push(header);
  }
  // None has them: the separator that splits the line most shows the person the names that exist.
  const [best] = found.sort((a, b) => b.fields.length - a.fields.length);
  return best ?? readHeader(file, ',');
}

function checkHeader(file: string, fields: readonly string[]): void {
  const empty = fields.indexOf('');
  if (empty >= 0) throw badHeader(file, `Column ${empty + 1} has no name in the header line`);
  const twice = fields.find((name, i) => fields.indexOf(name) !== i);
  if (twice !== undefined) throw badHeader(file, `Two columns have the name "${twice}"`);
}

/** Every table must have the columns of the file: a missing one would be empty in each of its rows. */
async function checkOtherTables({ inputs }: TableOptions, columns: string[], delimiter: CsvDelimiter) {
  for (const file of inputs.slice(1)) {
    const { fields } = await readHeader(file, delimiter);
    checkHeader(file, fields);
    const missing = columns.filter((name) => !fields.includes(name));
    if (missing.length > 0) throw headersDiffer(file, missing);
  }
}

/** The columns that go into the file, in the order of the table; the key is always one of them. */
function chooseColumns(options: TableOptions, { fields }: Header, key: string[]): string[] {
  const [file] = options.inputs as [string];
  if (options.columns === undefined) return fields;
  const listed = namesIn(options.columns, fields);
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
  const named = options.columns === undefined ? [] : namesIn(options.columns, fields);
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
  const key = namesIn(options.key, fields);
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
