// The build of `index build --key`: the plan of key-table.ts, the builder that a dataset document uses, and the
// refusals in the words of key-messages.ts.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { TabularError } from '@foliwake/tabular-core';

import { columnsOf } from './existing-file.js';
import { type BuildReport, buildPlanned, type PlannedBuild } from './index-build.js';
import { faultText, type InputStart, TableProblem } from './key-messages.js';
import { siteSecrets } from './site-secrets.js';
import { planTable, type TableOptions, type TablePlan } from './key-table.js';

/** The options of the builder that a table needs too, and those of the table. */
export type TableBuild = Omit<TableOptions, 'leaksSecret'> & Omit<PlannedBuild, 'format' | 'onInput'>;

/** What the person sees before the work begins. */
export interface Announced {
  columns: string[];
  /** Columns that the file now at --out does not have; empty when there is none, or no file. */
  added: string[];
}

export interface TableReport extends BuildReport {
  key: string[];
  tag: string;
}

const UTF8_FIX = 'Save it again as "CSV UTF-8".';

/** An error of the input in plain words; any other error as it is. */
function plainError(error: unknown, starts: readonly InputStart[], key: readonly string[]): unknown {
  if (error instanceof TabularError) {
    if (error.fault !== null) return new TableProblem(faultText(error.fault, starts, key));
    if (!error.message.endsWith('not UTF-8 text')) return new TableProblem(error.message);
    return new TableProblem(`${error.message}. ${UTF8_FIX}`);
  }
  const { code, message, path: file } = error as NodeJS.ErrnoException;
  if (code === 'OUTPUT_NOT_REPLACED') return new TableProblem(message);
  return code === 'ENOENT' && file !== undefined ? new TableProblem(`There is no file ${file}.`) : error;
}

async function addedColumns({ out }: TableBuild, { columns }: TablePlan): Promise<string[]> {
  const before = await columnsOf(out);
  return before === null ? [] : columns.filter((name) => !before.includes(name));
}

/** Builds the file. `announce` is called before any row is read, so that the person can still stop it. */
export async function buildTable(options: TableBuild, announce: (what: Announced) => void): Promise<TableReport> {
  const starts: InputStart[] = [];
  let key: string[] = [];
  try {
    // Before any name of a column is shown: a name may be a credential too.
    const { leaksSecret } = await siteSecrets(options.configFile);
    const table = await planTable({ ...options, leaksSecret });
    key = table.key;
    announce({ columns: table.columns, added: await addedColumns(options, table) });
    await mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
    const onInput = (input: string, rowsBefore: number) => void starts.push({ input, rowsBefore });
    const report = await buildPlanned({ ...options, format: 'csv', delimiter: table.delimiter, onInput }, table.plan);
    return { ...report, key, tag: table.plan.meta.tag };
  } catch (error) {
    throw plainError(error, starts, key);
  }
}
