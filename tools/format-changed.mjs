#!/usr/bin/env node
// Prettier on the files a change touches: `node tools/format-changed.mjs <base-ref> [--write]`.
//
// A file added by the change must be formatted. A modified file must be formatted only when it
// already was at the base: most old files predate the check, and a global reformat would collide
// with every open branch. Format an old file when you first touch it, in its own commit.
// Exit status: 0 when every checked file is formatted, 1 otherwise.
// PRETTIER_MODULE names the module to load (CI installs Prettier alone, without the workspace).
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const CHECKED = /\.(ts|tsx|js|mjs)$/;
const SKIPPED = [/(^|\/)dist\//, /(^|\/)core-contract\//, /^src\/vendor\//, /\.d\.ts$/];

const [base, flag] = process.argv.slice(2);
if (!base) {
  console.error('usage: node tools/format-changed.mjs <base-ref> [--write]');
  process.exit(2);
}
const prettier = await loadPrettier();

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

async function loadPrettier() {
  const name = process.env.PRETTIER_MODULE;
  const loaded = await import(name ? pathToFileURL(name).href : 'prettier');
  return loaded.default ?? loaded;
}

function changedFiles() {
  const lines = git('diff', '--name-status', '--diff-filter=AMR', `${base}...HEAD`).split('\n').filter(Boolean);
  return lines.map((line) => {
    const parts = line.split('\t');
    return { status: parts[0][0], file: parts.at(-1), before: parts[1] };
  });
}

async function isFormatted(file, text) {
  const options = { ...(await prettier.resolveConfig(file)), filepath: file };
  return prettier.check(text, options);
}

async function wasFormattedAtBase({ status, before }) {
  if (status === 'A') return true;
  const text = git('show', `${base}:${before}`);
  return isFormatted(before, text);
}

async function main() {
  const candidates = changedFiles().filter(({ file }) => CHECKED.test(file) && !SKIPPED.some((p) => p.test(file)));
  const unformatted = [];
  for (const change of candidates) {
    if (!(await wasFormattedAtBase(change))) continue;
    const text = await readFile(change.file, 'utf8');
    if (await isFormatted(change.file, text)) continue;
    if (flag === '--write') {
      const options = { ...(await prettier.resolveConfig(change.file)), filepath: change.file };
      await writeFile(change.file, await prettier.format(text, options));
    }
    unformatted.push(change.file);
  }
  if (unformatted.length === 0) return 0;
  const verb = flag === '--write' ? 'formatted' : 'not formatted (run with --write)';
  console.error(`${unformatted.length} file(s) ${verb}:\n${unformatted.map((file) => `  ${file}`).join('\n')}`);
  return flag === '--write' ? 0 : 1;
}

process.exit(await main());
