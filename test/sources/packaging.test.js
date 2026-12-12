// The plugin-author entry points `foliwake/plugin-api`, `foliwake/plugin-helpers`
// and `foliwake/conformance` resolve through package exports and typecheck in
// an external strict TypeScript project (strict + noUncheckedIndexedAccess,
// skipLibCheck off): their declarations are self-contained.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

import { REPO, removeDir, tempDir } from './helpers.js';

const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));

test('an external strict TypeScript plugin project typechecks against the published declarations', async () => {
  const dir = await tempDir('ts-consumer');
  dirs.push(dir);
  await mkdir(path.join(dir, 'node_modules', '@types'), { recursive: true });
  await symlink(REPO, path.join(dir, 'node_modules', 'foliwake'), 'dir');
  await symlink(path.join(REPO, 'node_modules', '@types', 'node'), path.join(dir, 'node_modules', '@types', 'node'), 'dir');
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'acme-plugin', version: '1.0.0', type: 'module' }));
  await writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2023', lib: ['ES2023'], module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: false, noEmit: true, types: ['node'] },
    include: ['plugin.ts'],
  }));
  await writeFile(path.join(dir, 'plugin.ts'), `
import { PLUGIN_API_VERSION, type PageResult, type PluginDescriptor, type SourcePlugin, type SourceSession } from 'foliwake/plugin-api';
import { frontMatterId, imageReferences, isValidPageId, substituteFrontMatterId } from 'foliwake/plugin-helpers';
import { type Fixtures, loadPluginPackage, runConformance } from 'foliwake/conformance';

export const descriptor: PluginDescriptor = {
  id: 'acme-source', displayName: 'Acme', packageVersion: '1.0.0', apiVersion: PLUGIN_API_VERSION, normalizationVersion: 'acme/1',
  configSchema: { type: 'object', properties: { url: { type: 'string', title: 'URL', kind: 'url' } }, required: ['url'] },
  credentialSchema: [{ name: 'token', label: 'Token', required: true, description: 'API token' }],
  capabilities: { readMode: 'immutable-revision', media: false, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'Acme', links: [], supported: [], unsupported: [] },
};

export function createPlugin(): SourcePlugin {
  return {
    descriptor,
    validateConfig: () => ({ ok: true }),
    async create(_settings, ctx): Promise<SourceSession> {
      const token: string | undefined = ctx.credentials['token'];
      return {
        checkConnection: async (op) => {
          const response = await op.fetch('https://example.com/token', { method: 'POST', body: 'grant=1', headers: { authorization: \`Bearer \${token ?? ''}\` } });
          return { ok: response.ok, target: 'example', revision: null, binding: 'acme:space', diagnostics: [] };
        },
        beginScan: async () => ({ scanId: 's', consistency: 'immutable-revision', revision: 'r1', binding: 'acme:space' }),
        listItems: async () => ({ items: [], next: null, complete: true }),
        readPage: async (request): Promise<PageResult> => {
          const markdown = substituteFrontMatterId(new TextEncoder().encode('---\\nid: x\\n---\\n'), request.pageId);
          const id: string | null = frontMatterId(markdown);
          const refs: Array<{ reference: string; path: string }> = imageReferences(markdown, 'a.md');
          void refs;
          if (!isValidPageId(id)) return { kind: 'missing', nativeId: request.nativeId, diagnostic: { code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'readPage', source: 's', nativeId: request.nativeId, origin: null, message: 'm', fix: null, retryable: false } };
          return { kind: 'ready', nativeId: request.nativeId, pageId: request.pageId, revision: 'r1', normalizationVersion: 'acme/1', fetchedAt: new Date().toISOString(), document: 'a.md', markdown, locations: { kind: 'ranges', ranges: [{ fromLine: 1, toLine: 3, origin: { kind: 'element', document: 'd', tab: null, element: 'title', field: null } }] }, media: [], diagnostics: [] };
        },
        readMedia: async () => ({ kind: 'error', diagnostic: { code: 'SOURCE_UNSUPPORTED', severity: 'error', operation: 'readMedia', source: 's', nativeId: null, origin: null, message: 'no media', fix: null, retryable: false }, retryable: false, retryAfterMs: null }),
        close: async () => {},
      };
    },
  };
}

const fixtures: Fixtures = { setup: async () => ({ source: { id: 'acme', owns: ['/acme'], settings: { url: 'https://example.com' }, credentials: { token: 'ACME_TOKEN' } } }) };
export async function conformance(): Promise<void> {
  runConformance({ plugin: await loadPluginPackage('.'), fixtures });
}
`);
  const tsc = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = await promisify(execFile)(process.execPath, [tsc, '-p', dir]).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
});

test('Engine additions typecheck in an external strict project (registerSecret, scanDir, budgets, validateGeneratedPage, plugin-testing)', async () => {
  const dir = await tempDir('ts-consumer-fr4');
  dirs.push(dir);
  await mkdir(path.join(dir, 'node_modules', '@types'), { recursive: true });
  await symlink(REPO, path.join(dir, 'node_modules', 'foliwake'), 'dir');
  await symlink(path.join(REPO, 'node_modules', '@types', 'node'), path.join(dir, 'node_modules', '@types', 'node'), 'dir');
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'acme-git', version: '1.0.0', type: 'module' }));
  await writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2023', lib: ['ES2023'], module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: false, noEmit: true, types: ['node'] },
    include: ['plugin.ts'],
  }));
  await writeFile(path.join(dir, 'plugin.ts'), `
import type { OperationContext, SessionContext } from 'foliwake/plugin-api';
import { type GeneratedPageDiagnostic, validateGeneratedPage } from 'foliwake/plugin-helpers';
import { type Checked, parseObjectSchema, validateDescriptor, validatePageResult, validateSettings } from 'foliwake/plugin-testing';
import type { Fixtures } from 'foliwake/conformance';

export function declare(ctx: SessionContext): void {
  if (!ctx.registerSecret) throw Object.assign(new Error('engine without registerSecret'), { code: 'SOURCE_UNSUPPORTED' });
  ctx.registerSecret('a-runtime-token-value');
}
export function budgets(op: OperationContext): string {
  if (op.scanDir === undefined) throw Object.assign(new Error('no scanDir'), { code: 'SOURCE_UNSUPPORTED' });
  const download: number | undefined = op.limits.maxDownloadBytes;
  const disk: number | undefined = op.limits.maxDiskBytes;
  void download;
  void disk;
  return op.scanDir;
}
export async function check(): Promise<GeneratedPageDiagnostic[]> {
  const d: Checked<unknown> = validateDescriptor({}) as Checked<unknown>;
  void d;
  const parsed = parseObjectSchema({ type: 'object', properties: {} });
  if (parsed.schema) validateSettings(parsed.schema, {}, { configDir: '/' });
  validatePageResult({}, { nativeId: 'n', pageId: 'p' });
  return validateGeneratedPage(new TextEncoder().encode('---\\nid: a\\n---\\n'), 'a.md');
}
export const fixtures: Fixtures = { setup: async () => ({ source: { id: 'a', owns: ['/a'], settings: {} } }), fetch: async () => new Response('x') };
`);
  const tsc = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = await promisify(execFile)(process.execPath, [tsc, '-p', dir]).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
});

test('the removed Git transport is not part of the public API (merge preparation)', async () => {
  // The engine entry re-exports the declarations of @foliwake/plugin-api: both are the public API.
  const entry = await readFile(path.join(REPO, 'dist', 'sources', 'plugin-api.d.ts'), 'utf8');
  const packageDeclarations = (await pluginApiDeclarations()).map(({ text }) => text);
  const api = [entry, ...packageDeclarations].join('\n');
  for (const name of ['requestEgress', 'EgressRequest', 'GitAuthorization', 'interface Egress', 'egress?:', 'GitSpawnRequest', 'GitSpawnResult', 'GitSpawnOutcome']) assert.ok(!api.includes(name), `plugin-api.d.ts still declares ${name}`);
  const testing = await readFile(path.join(REPO, 'dist', 'sources', 'plugin-testing.d.ts'), 'utf8');
  for (const name of ['createTestGitEgress', 'createTestGitLauncher', 'TestGitEgress', 'TestGitLauncher']) assert.ok(!testing.includes(name), `plugin-testing.d.ts still declares ${name}`);
  const kit = await readFile(path.join(REPO, 'dist', 'sources', 'conformance.d.ts'), 'utf8');
  assert.ok(!kit.includes('egress'), 'conformance.d.ts still declares an egress seam');
  for (const file of ['egress.js', 'git-launcher.js']) await assert.rejects(readFile(path.join(REPO, 'dist', 'sources', file)), { code: 'ENOENT' }, `dist/sources/${file} is still built`);
});

const PLUGIN_API_DIST = path.join(REPO, 'packages', 'plugin-api', 'dist');

/** Every declaration file the build of @foliwake/plugin-api emitted: { file, text }, `file` relative to its dist/. */
async function pluginApiDeclarations() {
  const entries = await readdir(PLUGIN_API_DIST, { recursive: true });
  const files = entries.filter((file) => file.endsWith('.d.ts')).sort();
  const read = async (file) => ({ file, text: await readFile(path.join(PLUGIN_API_DIST, file), 'utf8') });
  return Promise.all(files.map(read));
}

const importsOf = (text) => [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
/**
 * The import of a package declaration file (`from`, relative to the package's dist/) that does not name another
 * declaration file of the package, or null. Only `./` and `../` specifiers are package paths.
 */
function importOutsidePackage(from, specifier, packageFiles) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return specifier;
  const target = path.posix.join(path.posix.dirname(from), specifier.replace(/\.js$/, '.d.ts'));
  return packageFiles.has(target) ? null : specifier;
}

test('importOutsidePackage: bare specifiers and escapes are outside, sibling declaration files are not', () => {
  const files = new Set(['index.d.ts', 'source/page.d.ts', 'source/scan.d.ts']);
  assert.equal(importOutsidePackage('index.d.ts', './source/page.js', files), null);
  assert.equal(importOutsidePackage('source/page.d.ts', './scan.js', files), null);
  assert.equal(importOutsidePackage('source/page.d.ts', '../index.js', files), null);
  assert.equal(importOutsidePackage('index.d.ts', 'source/page.js', files), 'source/page.js');
  assert.equal(importOutsidePackage('index.d.ts', '@foliwake/plugin-api', files), '@foliwake/plugin-api');
  assert.equal(importOutsidePackage('source/page.d.ts', '../../../src/x.js', files), '../../../src/x.js');
  assert.equal(importOutsidePackage('index.d.ts', './missing.js', files), './missing.js');
});

const withoutComments = (code) => code.replace(/\/\/.*$/gm, '').replace(/export \{\};/, '').trim();

test('the declarations do not reach into engine internals', async () => {
  // The plugin API's declarations live in the package @foliwake/plugin-api, which the engine entry re-exports.
  // The engine's public declarations import nothing but each other and that package. Each of the package's
  // declaration files imports only declaration files of the package, and each compiles to no run-time code.
  const declarationsOnly = ['./plugin-api.js', '@foliwake/plugin-api'];
  for (const name of ['plugin-api', 'plugin-helpers', 'conformance', 'plugin-testing']) {
    const text = await readFile(path.join(REPO, 'dist', 'sources', `${name}.d.ts`), 'utf8');
    const imports = importsOf(text);
    assert.ok(imports.every((i) => declarationsOnly.includes(i)), `${name}.d.ts imports ${imports.join(', ')}`);
  }
  const declarations = await pluginApiDeclarations();
  const packageFiles = new Set(declarations.map(({ file }) => file.split(path.sep).join('/')));
  assert.ok(packageFiles.size > 1, 'the package has its declaration files');
  for (const { file, text } of declarations) {
    const posixFile = file.split(path.sep).join('/');
    const outside = importsOf(text).filter((i) => importOutsidePackage(posixFile, i, packageFiles) !== null);
    assert.deepEqual(outside, [], `plugin-api ${file} imports only the package's declarations`);
    const code = await readFile(path.join(PLUGIN_API_DIST, file.replace(/\.d\.ts$/, '.js')), 'utf8');
    assert.equal(withoutComments(code), '', `plugin-api ${file.replace(/\.d\.ts$/, '.js')} has no run-time code`);
  }
  const pkg = JSON.parse(await readFile(path.join(REPO, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.exports), ['./plugin-api', './plugin-helpers', './conformance', './plugin-testing', './package.json']);
  const helpers = await import('foliwake/plugin-helpers').catch(() => null);
  if (helpers) assert.equal(typeof helpers.substituteFrontMatterId, 'function');
});
