// Component asset descriptor rules (content-components.md §8.1), shared by
// the `check` command (src/cli/descriptor-check.js, reads the working directory)
// and code release validation (src/publish/code.js, reads the captured
// release files). The caller supplies file access, so both see one rule set.

import { BLOCKS_ENTRY_RULE, type BlocksEntry, parseBlocksEntry } from './blocks-entry.js';
import type { Diagnostic } from './diagnostic-types.js';

export const DESCRIPTOR_PATH = 'components/components.json';
export const COMPONENT_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** components/components.json once validated: which assets each component has. */
export interface ComponentDescriptor {
  htmlContract: number;
  /** `ui`: the block's labels by UI language, then key (blocks contract BlockMeta.ui) */
  components: Record<string, { css: boolean; js: boolean; ui?: Record<string, Record<string, string>> }>;
  /** The module an embedding app loads to enhance blocks (blocks-entry.ts); absent: pages stay static. */
  blocks?: BlocksEntry;
}

const TOP_LEVEL_KEYS = ['htmlContract', 'components', 'blocks'];

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A valid `ui`: language → key → non-empty text. */
function validUi(value: unknown): boolean {
  return isPlainObject(value) && Object.values(value).every((labels) => isPlainObject(labels) && Object.values(labels).every((text) => typeof text === 'string' && text !== ''));
}

function diagnostic(code: string, severity: Diagnostic['severity'], file: string, message: string, fix: string | null = null, component: string | null = null): Diagnostic {
  return { code, severity, file, line: 1, column: 1, component, field: null, message, fix };
}

// The optional `blocks` key: valid by the shared rule, and its entry is a file of the release.
async function blocksDiagnostics(value: unknown, hasFile: DescriptorChecks['hasFile']): Promise<Diagnostic[]> {
  const blocks = parseBlocksEntry(value);
  if (blocks === null) {
    return [diagnostic('CODE_DESCRIPTOR_INVALID', 'error', DESCRIPTOR_PATH, BLOCKS_ENTRY_RULE)];
  }
  if (await hasFile(blocks.entry)) return [];
  const message = `"blocks.entry" names ${blocks.entry}, which is not in the release.`;
  const fix = `Create ${blocks.entry} or point "blocks.entry" at the module that enhances the blocks.`;
  return [diagnostic('CODE_ASSET_MISSING', 'error', blocks.entry, message, fix)];
}

export interface DescriptorChecks {
  /** Descriptor text; throws (error.code 'ENOENT' when missing). */
  readText: () => Promise<string>;
  /** A regular file exists at a release-relative path. */
  hasFile: (relativePath: string) => Promise<boolean>;
  /** Version the generator produces. */
  htmlContract: number;
  /** Every generator schema name (each must be declared). */
  schemaNames: readonly string[];
}

/** Diagnostics; errors block, CODE_ASSET_UNDECLARED is a warning. */
export async function validateDescriptor({ readText, hasFile, htmlContract, schemaNames }: DescriptorChecks): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  let descriptor: unknown;
  try {
    descriptor = JSON.parse(await readText());
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'File not found.' : `Cannot read it as JSON: ${(error as Error).message}`;
    return [diagnostic('CODE_DESCRIPTOR_INVALID', 'error', DESCRIPTOR_PATH, reason, `Create it as {"htmlContract": ${htmlContract}, "components": {…}}.`)];
  }

  const invalid = (message: string, fix: string | null = null, component: string | null = null) =>
    diagnostics.push(diagnostic('CODE_DESCRIPTOR_INVALID', 'error', DESCRIPTOR_PATH, message, fix, component));

  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    invalid('The descriptor must be a JSON object.');
    return diagnostics;
  }
  const record = descriptor as Record<string, unknown>; // a JSON object (checked above)
  for (const key of Object.keys(record)) {
    if (!TOP_LEVEL_KEYS.includes(key)) invalid(`Unknown top-level key "${key}".`, `Allowed keys: ${TOP_LEVEL_KEYS.join(', ')}.`);
  }
  if ('blocks' in record) diagnostics.push(...(await blocksDiagnostics(record.blocks, hasFile)));
  if (record.htmlContract !== htmlContract) {
    invalid(`htmlContract is ${JSON.stringify(record.htmlContract)}, but the generator produces version ${htmlContract}.`, `Set "htmlContract": ${htmlContract}.`);
  }
  const components = record.components;
  if (components === null || typeof components !== 'object' || Array.isArray(components)) {
    invalid('"components" must be an object mapping names to {"css": boolean, "js": boolean}.');
    return diagnostics;
  }

  for (const [name, entry] of Object.entries(components)) {
    if (!COMPONENT_NAME_PATTERN.test(name)) {
      invalid(`Invalid component name "${name}".`, 'Use lowercase letters, digits and hyphens, starting with a letter.', name);
      continue;
    }
    const fields = entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
    const keys = fields ? Object.keys(fields).filter((key) => key !== 'ui').sort() : null;
    if (!fields || !keys || keys.join(',') !== 'css,js' || typeof fields.css !== 'boolean' || typeof fields.js !== 'boolean' || ('ui' in fields && !validUi(fields.ui))) {
      invalid(`Component "${name}" must be exactly {"css": boolean, "js": boolean}, optionally with "ui": {language: {key: text}}.`, null, name);
      continue;
    }
    for (const kind of ['css', 'js'] as const) {
      const relative = `components/${name}/${name}.${kind}`;
      const exists = await hasFile(relative);
      if (fields[kind] && !exists) {
        diagnostics.push(diagnostic('CODE_ASSET_MISSING', 'error', relative, `The descriptor declares ${kind} for "${name}", but the file does not exist.`, `Create ${relative} or set "${kind}": false.`, name));
      } else if (!fields[kind] && exists) {
        diagnostics.push(diagnostic('CODE_ASSET_UNDECLARED', 'warning', relative, `The file exists, but the descriptor says "${kind}": false, so it is never loaded.`, `Set "${kind}": true for "${name}" or delete the file.`, name));
      }
    }
  }

  for (const name of schemaNames) {
    if (!Object.hasOwn(components, name)) {
      diagnostics.push(diagnostic('CODE_SCHEMA_NOT_DECLARED', 'error', DESCRIPTOR_PATH, `Content schema "${name}" has no entry in the descriptor.`, `Add "${name}": {"css": …, "js": …}.`, name));
    }
  }
  return diagnostics;
}

/**
 * The components of a page whose stylesheet the page shell links: the names in
 * `used` that match COMPONENT_NAME_PATTERN and that the descriptor declares with
 * "css": true, sorted, without duplicates. `descriptor` is whatever was read
 * (a store record or a local file), so anything that is not such an object
 * gives no names.
 */
export function shellStylesheets(used: readonly string[] | null | undefined, descriptor: unknown): string[] {
  const components = descriptor !== null && typeof descriptor === 'object' ? (descriptor as { components?: unknown }).components : null;
  if (!used || components === null || typeof components !== 'object') return [];
  const declared = components as Record<string, unknown>;
  // Defense in depth: a validated descriptor has no other names, and a stylesheet
  // URL is never built from one.
  const linked = used.filter((name) => {
    if (typeof name !== 'string' || !COMPONENT_NAME_PATTERN.test(name)) return false;
    const entry = Object.hasOwn(declared, name) ? declared[name] : null;
    return entry !== null && typeof entry === 'object' && (entry as { css?: unknown }).css === true;
  });
  return [...new Set(linked)].sort();
}

/** Components whose HTML cannot do its job without the frontend's script: the `embed` plays only through it. */
const SCRIPT_COMPONENTS: ReadonlySet<string> = new Set(['embed']);

/**
 * Whether a page uses the engine's video player (`embed` fences): its entry lists player origins
 * (`metadata.embed_origins`, a page result's `embedOrigins`). A site block of the same name does not.
 */
export function usesEmbedPlayer(origins: unknown): boolean {
  return Array.isArray(origins) && origins.length > 0;
}

/**
 * Whether a descriptor's `components` declares `name` well enough for a page that uses it: declared, and, when the
 * page uses the engine's player (`usesPlayer`), the `embed` with `"js": true`. A site's own `:::embed` block keeps
 * the plain rule. The one rule of check, preview and publish.
 */
export function declaresComponent(
  declared: Readonly<Record<string, unknown>>,
  name: string,
  usesPlayer = false,
): boolean {
  if (!Object.hasOwn(declared, name)) return false;
  if (!usesPlayer || !SCRIPT_COMPONENTS.has(name)) return true;
  const entry = declared[name];
  return entry !== null && typeof entry === 'object' && (entry as { js?: unknown }).js === true;
}

/** What a page using components records: their names and, for the engine's player, its origins. */
export interface ComponentUse {
  metadata?: { components?: readonly string[]; embed_origins?: unknown } | null;
}

/** The components one entry uses that `declared` does not declare well enough (the player needs `"js": true`). */
export function undeclaredComponentsOf(entry: ComponentUse, declared: Readonly<Record<string, unknown>>): string[] {
  const player = usesEmbedPlayer(entry.metadata?.embed_origins);
  return (entry.metadata?.components ?? []).filter((name) => !declaresComponent(declared, name, player));
}

/** The components `entries` use that `declared` does not declare well enough, sorted, each once. */
export function undeclaredComponents(
  entries: readonly ComponentUse[],
  declared: Readonly<Record<string, unknown>>,
): string[] {
  return [...new Set(entries.flatMap((entry) => undeclaredComponentsOf(entry, declared)))].sort();
}

/**
 * Whether the descriptor is the site's own `components/components.json` (false), the one the engine generates from
 * the block folders (true), or not known, as for a stored code release (null). The fix differs.
 */
export type DescriptorSource = boolean | null;

/** Whether a page's use of `name` needs the component's script: the engine's player needs `embed.js`. */
export function needsScript(name: string, usesPlayer: boolean): boolean {
  return usesPlayer && SCRIPT_COMPONENTS.has(name);
}

/** Why a declared component is not enough: it lacks the script its player needs. */
export function missingScriptProblem(name: string, generated: DescriptorSource = null): string {
  if (generated === true) return `"${name}" has no components/${name}/${name}.js, and its player needs the script`;
  return `"${name}" is declared in ${DESCRIPTOR_PATH} without "js": true, and its player needs the script`;
}

/** How to add the script a component needs (a sentence without its final period). */
export function missingScriptFix(name: string, generated: DescriptorSource = null): string {
  const file = `components/${name}/${name}.js`;
  const written = `Set "js": true for "${name}" in ${DESCRIPTOR_PATH} and add ${file}`;
  if (generated === false) return written;
  if (generated === true) return `Add ${file}: the descriptor generated from the block folders then declares it`;
  return `${written} (a site without its own ${DESCRIPTOR_PATH}: add ${file} only)`;
}

/** How to declare a component a page uses but the descriptor lacks (a clause; callers add their alternative). */
export function declareComponentFix(name: string, generated: boolean, scriptNeeded: boolean): string {
  const folder = `components/${name}/`;
  if (generated && scriptNeeded) return `Create ${folder}${name}.js (and ${name}.css for its look)`;
  if (generated) return `Create ${folder} with ${name}.css or ${name}.js`;
  const js = scriptNeeded ? 'true' : '…';
  return `Add "${name}": {"css": …, "js": ${js}} to ${DESCRIPTOR_PATH} with its files under ${folder}`;
}

/**
 * The undeclared components as every refusal names them (check, previews, publish, migration, promotion): the
 * names, then, for each one declared without its script, the problem and its fix.
 */
export function undeclaredComponentsText(
  names: readonly string[],
  declared: Readonly<Record<string, unknown>>,
): string {
  const withoutScript = names.filter((name) => Object.hasOwn(declared, name));
  if (withoutScript.length === 0) return names.join(', ');
  const notes = withoutScript.map((name) => `${missingScriptProblem(name)}. ${missingScriptFix(name)}`);
  return `${names.join(', ')} (${notes.join(' ')})`;
}
