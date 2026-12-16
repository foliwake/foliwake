#!/usr/bin/env node
// `pnpm core:contract`: writes the contract of core over HTTP to core-contract/ for clients outside this
// repository (the open `@foliwake/cli` copies these files into `@foliwake/core-contract`):
//
//   manifest.json  the API version, the contract digest and each procedure's kind (query or mutation)
//   errors.json    the error categories and the error codes found in the engine's sources, with their category
//   index.d.ts     every procedure's input and output as TypeScript, and the nested CoreCaller
//   rules.json     input rules a client checks before it asks (the ID of a site the server creates)
//
// The digest in manifest.json covers the procedures only: a change of rules.json does not make a server that
// answers the same procedures look like another contract.
//
// `--check` writes nothing and exits 1 when a file differs from what the router gives now;
// test/core/contract.test.js runs the same comparison.
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { declarations } from './core-contract-types.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONTRACT_DIR = path.join(ROOT, 'core-contract');

/** Codes a client itself raises when the server cannot answer as core. */
const CLIENT_CODES = {
  SERVER_UNREACHABLE: 'unavailable',
  SERVER_FAILED: 'internal',
};

/** Where core's codes are written: a refusal, a full error, an entry of a fixed-text table. */
const CODE_PATTERNS = [
  /refusal\(\s*'([A-Z][A-Z0-9_]+)',\s*'([a-z_]+)'/g,
  /code: '([A-Z][A-Z0-9_]+)',\s*category: '([a-z_]+)'/g,
  /^\s+([A-Z][A-Z0-9_]+): \{\s*(?:code: '[A-Z0-9_]+',\s*)?category: '([a-z_]+)'/gm,
];

/** The engine errors core passes on (src/core/operations/engine-errors.ts): sets by category. */
const ENGINE_SETS = { CONFLICTS: 'conflict', NOT_FOUND: 'not_found', BUSY: 'busy', UNAVAILABLE: 'unavailable' };

async function sourceTexts() {
  const dir = path.join(ROOT, 'src');
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.ts'));
  return Promise.all(files.map((entry) => readFile(path.join(entry.parentPath, entry.name), 'utf8')));
}

function engineSetCodes(text) {
  const found = [];
  for (const [name, category] of Object.entries(ENGINE_SETS)) {
    const match = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(text);
    for (const code of match?.[1].match(/[A-Z][A-Z0-9_]+/g) ?? []) found.push([code, category]);
  }
  return found;
}

/** Each code with the categories it is raised with, sorted. */
async function errorCodes(categories) {
  const codes = new Map(Object.entries(CLIENT_CODES).map(([code, category]) => [code, new Set([category])]));
  const add = (code, category) => {
    if (!categories.includes(category)) return;
    if (!codes.has(code)) codes.set(code, new Set());
    codes.get(code).add(category);
  };
  for (const text of await sourceTexts()) {
    for (const pattern of CODE_PATTERNS) for (const [, code, category] of text.matchAll(pattern)) add(code, category);
    for (const [code, category] of engineSetCodes(text)) add(code, category);
  }
  const sorted = [...codes.keys()].sort();
  return Object.fromEntries(sorted.map((code) => [code, [...codes.get(code)].sort().join(' | ')]));
}

/** errors.json: one line per category and per code. */
function errorsJson({ categories, codes }) {
  const line = ([code, category]) => `    ${JSON.stringify(code)}: ${JSON.stringify(category)}`;
  const lines = Object.entries(codes).map(line);
  const list = categories.map((category) => `    ${JSON.stringify(category)}`);
  return `{\n  "categories": [\n${list.join(',\n')}\n  ],\n  "codes": {\n${lines.join(',\n')}\n  }\n}\n`;
}

/** rules.json: the rule of a created site's ID (src/core/sites/create-schema.ts) as data. */
async function rulesJson() {
  const schema = await import(pathToFileURL(path.join(ROOT, 'dist/core/sites/create-schema.js')).href);
  const createdSiteId = {
    pattern: schema.CREATED_SITE_ID.source,
    maxLength: schema.CREATED_SITE_ID_MAX,
    rule: schema.CREATED_SITE_ID_RULE,
  };
  return `${JSON.stringify({ createdSiteId }, null, 2)}\n`;
}

/** The files of the contract, by name, as the router and the sources give them now. */
export async function contractFiles() {
  const contract = await import(pathToFileURL(path.join(ROOT, 'dist/core/contract.js')).href);
  const { CORE_ERROR_CATEGORIES } = await import(pathToFileURL(path.join(ROOT, 'dist/core/errors.js')).href);
  const procedures = contract.procedureSchemas();
  const digest = contract.contractDigest(procedures);
  const manifest = { api: contract.CORE_API, digest, procedures: contract.procedureManifest() };
  const errors = { categories: [...CORE_ERROR_CATEGORIES], codes: await errorCodes(CORE_ERROR_CATEGORIES) };
  const types = declarations({ api: contract.CORE_API, digest, procedures, errors });
  return {
    'manifest.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'errors.json': errorsJson(errors),
    'index.d.ts': types,
    'rules.json': await rulesJson(),
  };
}

async function differing(files) {
  const stale = [];
  for (const [name, text] of Object.entries(files)) {
    const current = await readFile(path.join(CONTRACT_DIR, name), 'utf8').catch(() => null);
    if (current !== text) stale.push(name);
  }
  return stale;
}

async function main(args) {
  const files = await contractFiles();
  if (args.includes('--check')) {
    const stale = await differing(files);
    if (stale.length) console.error(`core-contract: out of date: ${stale.join(', ')}; run pnpm core:contract`);
    return stale.length ? 1 : 0;
  }
  await mkdir(CONTRACT_DIR, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(CONTRACT_DIR, name), text);
  console.log(`core-contract/: ${Object.keys(files).join(', ')}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
