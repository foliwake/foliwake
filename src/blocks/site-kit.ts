// Files the engine gives to site code (site-kit/ in the engine package):
// block-kit, the module `@foliwake/block-kit` of block JavaScript (with the vendored lit-html
// it imports on a page's first render), its declaration for editors, and the JSON Schema of block
// definitions. None is copied into a site's repository. The kit, lit-html and the declaration are the
// published package `@foliwake/block-kit` (a pinned devDependency), copied by `pnpm blocks:kit`
// (tools/block-kit-sync.mjs); its readable block-kit.debug.js is never copied.
//
// - block-kit: a block imports it as `@foliwake/block-kit` (`import { defineBlock, html } from
//   '@foliwake/block-kit'`); every page maps the specifier to its code release's kit with an
//   import map (release-formats/import-map.ts). `foliwake dev` serves the kit at
//   /_foliwake/block-kit.js (the local code root is /); every code release gets it at
//   `_foliwake/block-kit.js` (served as /code/<cd>/_foliwake/block-kit.js, immutable like
//   all its code), so a release always runs the kit it was prepared and tested with.
// - The declaration: written to `.foliwake/types/foliwake.d.ts` of a code folder
//   (types.ts), where `foliwake create`'s jsconfig maps the specifier.
// - The schema: served by `foliwake dev` at /_foliwake/block-1.schema.json, and
//   written for editors to `.foliwake/schemas/` of a code folder (git-ignored),
//   which the `$schema` of each definition names.
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BLOCK_SCHEMA_FILE } from './schema.js';

/** The engine package root (dist/blocks/ → ../..). */
const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SITE_KIT_DIR = path.join(ENGINE_ROOT, 'site-kit');

/** The URL folder of engine files in the local code root, and their folder in a code release. */
export const ENGINE_PREFIX = '_foliwake';
export const BLOCK_KIT_FILE = 'block-kit.js';
/** lit-html 3.3.3 as the kit package vendors it (BSD-3-Clause: site-kit/lit-html.LICENSE, the kit's header). */
export const LIT_HTML_FILE = 'lit-html.js';
/** The kit's declaration for editors (not served, not released). */
export const BLOCK_KIT_TYPES_FILE = 'block-kit.d.ts';
/** The engine's files in every code release. */
const RELEASE_FILES: readonly string[] = Object.freeze([BLOCK_KIT_FILE, LIT_HTML_FILE]);
/** The schema file in a code folder, and the `$schema` value of `components/<name>/<name>.json`. */
export const LOCAL_SCHEMA_PATH = `.foliwake/schemas/${BLOCK_SCHEMA_FILE}`;
export const DEFINITION_SCHEMA_REF = `../../${LOCAL_SCHEMA_PATH}`;

/** Engine files served under /_foliwake/ by `foliwake dev`, with their content types. */
export const ENGINE_FILES: Readonly<Record<string, string>> = Object.freeze({
  [BLOCK_KIT_FILE]: 'text/javascript; charset=utf-8',
  [LIT_HTML_FILE]: 'text/javascript; charset=utf-8',
  [BLOCK_SCHEMA_FILE]: 'application/schema+json',
});

/** Whether decoded request segments name an engine file (`/_foliwake/<file>`). */
export function isEngineFile(segments: readonly string[]): boolean {
  return segments.length === 2 && segments[0] === ENGINE_PREFIX && Object.hasOwn(ENGINE_FILES, segments[1]);
}

const cache = new Map<string, Buffer>();
export function engineFileBytes(name: string): Buffer {
  if (!Object.hasOwn(ENGINE_FILES, name) && name !== BLOCK_KIT_TYPES_FILE) throw new Error(`not an engine file: ${name}`);
  let bytes = cache.get(name);
  if (!bytes) cache.set(name, (bytes = readFileSync(path.join(SITE_KIT_DIR, name))));
  return bytes;
}

/**
 * The captured files of a code release plus the engine's: the kit and lit-html,
 * always (every page maps `@foliwake/block-kit` to them). Files under `_foliwake/` are the
 * engine's, never inputs (like shell.json). Returns the same map.
 */
export function withEngineFiles(files: Map<string, Buffer>): Map<string, Buffer> {
  for (const file of [...files.keys()]) if (file.startsWith(`${ENGINE_PREFIX}/`)) files.delete(file);
  for (const name of RELEASE_FILES) files.set(`${ENGINE_PREFIX}/${name}`, engineFileBytes(name));
  return files;
}

/**
 * Writes (or refreshes) the schema for editors in `codeRoot`; returns its path relative to it.
 * Never writes through a symbolic link: a linked `.foliwake`, `schemas` or file is refused.
 */
export async function writeLocalSchema(codeRoot: string): Promise<string> {
  const parts = LOCAL_SCHEMA_PATH.split('/');
  const target = path.join(codeRoot, ...parts);
  for (let depth = 1; depth <= parts.length; depth++) {
    const info = await lstat(path.join(codeRoot, ...parts.slice(0, depth))).catch(() => null);
    if (info?.isSymbolicLink()) throw new Error(`${parts.slice(0, depth).join('/')} is a symbolic link; the schema is not written through links`);
  }
  const bytes = engineFileBytes(BLOCK_SCHEMA_FILE);
  const current = await readFile(target).catch(() => null);
  if (!current?.equals(bytes)) {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  return LOCAL_SCHEMA_PATH;
}
