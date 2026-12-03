// The plugin-author entry points `foliwake/plugin-api`, `foliwake/plugin-helpers`
// and `foliwake/conformance` resolve through package exports and typecheck in
// an external strict TypeScript project (strict + noUncheckedIndexedAccess,
// skipLibCheck off): their declarations are self-contained.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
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
  const api = await readFile(path.join(REPO, 'dist', 'sources', 'plugin-api.d.ts'), 'utf8');
  for (const name of ['requestEgress', 'EgressRequest', 'GitAuthorization', 'interface Egress', 'egress?:', 'GitSpawnRequest', 'GitSpawnResult', 'GitSpawnOutcome']) assert.ok(!api.includes(name), `plugin-api.d.ts still declares ${name}`);
  const testing = await readFile(path.join(REPO, 'dist', 'sources', 'plugin-testing.d.ts'), 'utf8');
  for (const name of ['createTestGitEgress', 'createTestGitLauncher', 'TestGitEgress', 'TestGitLauncher']) assert.ok(!testing.includes(name), `plugin-testing.d.ts still declares ${name}`);
  const kit = await readFile(path.join(REPO, 'dist', 'sources', 'conformance.d.ts'), 'utf8');
  assert.ok(!kit.includes('egress'), 'conformance.d.ts still declares an egress seam');
  for (const file of ['egress.js', 'git-launcher.js']) await assert.rejects(readFile(path.join(REPO, 'dist', 'sources', file)), { code: 'ENOENT' }, `dist/sources/${file} is still built`);
});

test('the declarations do not reach into engine internals', async () => {
  // Declaration-only parts of the plugin API, re-exported by plugin-api: the Git acquisition types, the
  // acquisition cache, the path claimant, the settings schema dictionary, the block definitions, what readPage
  // receives about the site, the diagnostics and the optional single-item reads of an author's view. Each is checked like plugin-api itself (it imports only these modules) and must compile
  // to no run-time code.
  const parts = ['plugin-repository', 'plugin-item-cache', 'plugin-path-claimant', 'plugin-schema', 'plugin-blocks', 'plugin-read-site', 'plugin-fetch', 'plugin-diagnostics', 'plugin-view'];
  const declarationsOnly = ['./plugin-api.js', ...parts.map((part) => `./${part}.js`)];
  for (const name of ['plugin-api', ...parts, 'plugin-helpers', 'conformance', 'plugin-testing']) {
    const text = await readFile(path.join(REPO, 'dist', 'sources', `${name}.d.ts`), 'utf8');
    const imports = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    assert.ok(imports.every((i) => declarationsOnly.includes(i)), `${name}.d.ts imports ${imports.join(', ')}`);
  }
  for (const part of parts) {
    const code = await readFile(path.join(REPO, 'dist', 'sources', `${part}.js`), 'utf8');
    assert.equal(code.replace(/\/\/.*$/gm, '').replace(/export \{\};/, '').trim(), '', `${part}.js has no run-time code`);
  }
  const pkg = JSON.parse(await readFile(path.join(REPO, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.exports), ['./plugin-api', './plugin-helpers', './conformance', './plugin-testing', './package.json']);
  const helpers = await import('foliwake/plugin-helpers').catch(() => null);
  if (helpers) assert.equal(typeof helpers.substituteFrontMatterId, 'function');
});
