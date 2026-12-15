// Loading plugin packages (registry.ts): module checks, the bundled plugins, node_modules lookup and package entries.
import { readFileSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as localMarkdown from './local-markdown/index.js';
import type { LoadedPlugin, RegisteredPlugin } from './registry-types.js';
import { validateDescriptor } from './validate.js';

export const ENGINE_PACKAGE = fileURLToPath(new URL('../../package.json', import.meta.url));

/** Exported entry shapes the registry understands (named in its errors). */
export const SUPPORTED_EXPORTS =
  'package.json "exports" as a string, {".": string}, {".": {"import"|"default": string}} or {"import"|"default": string}; otherwise "main"; otherwise index.js';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function enginePackageVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync(ENGINE_PACKAGE, 'utf8'));
  return isRecord(parsed) && typeof parsed.version === 'string' ? parsed.version : '0.0.0';
}

// Checks one module's exports: `descriptor` and `createPlugin()`, consistent with each other.
function checkModule(
  exports: unknown,
  where: string,
  packageVersion: string,
  packageName: string | null,
  bundled: boolean,
): { plugin: RegisteredPlugin | null; problem: string | null; incompatible: boolean } {
  const fail = (problem: string, incompatible = false) => ({
    plugin: null,
    problem: `${where}: ${problem}`,
    incompatible,
  });
  if (!isRecord(exports)) return fail('the module has no exports');
  const descriptorExport: unknown = exports.descriptor;
  const factory: unknown = exports.createPlugin;
  if (descriptorExport === undefined || typeof factory !== 'function')
    return fail('the package must export `descriptor` and `createPlugin()`');
  const checked = validateDescriptor(
    isRecord(descriptorExport) ? { ...descriptorExport, packageVersion } : descriptorExport,
  );
  if (!checked.ok) return fail(checked.problem, checked.incompatible === true);
  let created: unknown;
  try {
    created = factory();
  } catch (error) {
    return fail(`createPlugin() threw: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (
    !isRecord(created) ||
    typeof created.validateConfig !== 'function' ||
    typeof created.create !== 'function' ||
    !isRecord(created.descriptor) ||
    created.descriptor.id !== checked.value.id
  ) {
    return fail('createPlugin() must return { descriptor, validateConfig(), create() } for the same plugin id');
  }
  const validateConfig = created.validateConfig;
  const create = created.create;
  const descriptor = checked.value;
  // The engine calls the plugin only through these two bound functions, with the validated descriptor.
  const plugin: LoadedPlugin = {
    descriptor,
    validateConfig: (settings): unknown => Reflect.apply(validateConfig, created, [settings]),
    create: async (settings, ctx): Promise<unknown> => Reflect.apply(create, created, [settings, ctx]),
  };
  return {
    plugin: {
      id: descriptor.id,
      package: packageName,
      packageVersion,
      apiVersion: 1,
      normalizationVersion: descriptor.normalizationVersion,
      bundled,
      origin: bundled ? 'bundled' : 'package',
      descriptor,
      plugin,
    },
    problem: null,
    incompatible: false,
  };
}

// Bundled plugins, checked like packages: local-markdown; `cli-push` usable by id, never listed
// (src/sources/cli-push/).
export const bundled = (module: unknown, name: string): RegisteredPlugin =>
  checkModule(module, `bundled ${name}`, enginePackageVersion(), null, true).plugin ?? invalidBundled(name);
export const bundledPlugins = (): RegisteredPlugin[] => [bundled(localMarkdown, 'local-markdown')];
function invalidBundled(name: string): never { throw new Error(`bundled ${name} is invalid`); } // prettier-ignore

// Node's node_modules lookup for a bare package name, starting at `dir`.
export async function findPackageDir(name: string, dir: string): Promise<string | null> {
  let current = path.resolve(dir);
  for (;;) {
    const candidate = path.join(current, 'node_modules', ...name.split('/'));
    try {
      if ((await stat(path.join(candidate, 'package.json'))).isFile()) return candidate;
    } catch {
      // not here; keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// The ESM entry of a package: exports "." (string, or import/default condition), else main, else index.js.
function entryOf(manifest: Record<string, unknown>): string | null {
  const pick = (value: unknown): string | null => {
    if (typeof value === 'string') return value;
    if (isRecord(value)) return pick(value.import) ?? pick(value.default) ?? pick(value['.']);
    return null;
  };
  if (manifest.exports !== undefined) return pick(manifest.exports);
  return typeof manifest.main === 'string' ? manifest.main : 'index.js';
}

/** Engine libraries that are never plugins: none of them is imported by the plugin loader. */
const ENGINE_LIBRARIES = new Set(['@foliwake/eligibility']);

/** Whether `file`'s real path (links followed) is inside `dir`'s real path. */
async function isInside(dir: string, file: string): Promise<boolean> {
  try {
    const [realDir, realFile] = await Promise.all([realpath(dir), realpath(file)]);
    return realFile === realDir || realFile.startsWith(`${realDir}${path.sep}`);
  } catch {
    return false;
  }
}

/**
 * The entry to import, or why there is none: checked before anything is imported. An engine library is refused
 * by name, and the entry, links followed, must lie inside the package's own directory.
 */
async function pluginEntryOf(packageDir: string, manifest: Record<string, unknown>, name: string) {
  if (ENGINE_LIBRARIES.has(name)) return { problem: 'is an engine library, not a plugin' };
  const entryFile = entryOf(manifest);
  const resolved = entryFile ? path.resolve(packageDir, entryFile) : null;
  if (!resolved || !(await isInside(packageDir, resolved))) {
    return { problem: `has no ESM entry inside the package (supported: ${SUPPORTED_EXPORTS})` };
  }
  return { entry: resolved };
}

/** One plugin package directory loaded as the registry loads it (also the conformance kit's loader). */
export async function loadPackageDir(
  packageDir: string,
  where = path.basename(packageDir),
): Promise<
  | { ok: true; plugin: RegisteredPlugin }
  | { ok: false; problem: string; incompatible: boolean; pluginId: string | null }
> {
  const fail = (problem: string, incompatible = false, pluginId: string | null = null) => ({
    ok: false as const,
    problem,
    incompatible,
    pluginId,
  });
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  } catch {
    return fail('package.json cannot be read');
  }
  if (!isRecord(manifest) || typeof manifest.version !== 'string') return fail('package.json has no version');
  const name = typeof manifest.name === 'string' ? manifest.name : path.basename(packageDir);
  const target = await pluginEntryOf(packageDir, manifest, name);
  if (target.entry === undefined) return fail(target.problem);
  let exports: unknown;
  try {
    exports = await import(pathToFileURL(target.entry).href);
  } catch (error) {
    return fail(`cannot be imported (${error instanceof Error ? error.message : String(error)})`);
  }
  const checked = checkModule(exports, where, manifest.version, name, false);
  if (!checked.plugin) {
    const id =
      isRecord(exports) && isRecord(exports.descriptor) && typeof exports.descriptor.id === 'string'
        ? exports.descriptor.id
        : null;
    return fail((checked.problem ?? 'invalid plugin').replace(`${where}: `, ''), checked.incompatible, id);
  }
  return { ok: true, plugin: checked.plugin };
}
