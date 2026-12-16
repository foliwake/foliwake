// The engine package as `npm pack` produces it (what a deployment installs):
// it must contain the compiled engine (dist/ with its build stamp), the
// launchers the bin and the scripts run, every file the package exports
// name, and the runtime templates the engine reads — and none of the
// repository-only material (TypeScript sources, tests, documentation,
// agent/CI configuration, source maps).
//
// Fast part (always): `npm pack --dry-run --json --ignore-scripts` lists the
// tarball contents of the current build (the test runner builds first).
//
// OPT-IN part (FOLIWAKE_PACK_TEST=1): packs the real tarball (prepack build
// included), installs it offline (`pnpm install --offline`, from the local
// pnpm store) into a fresh directory OUTSIDE the repository and runs the
// installed `foliwake` bin there.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { indexedFile, withBrokenTail } from '../files/indexed-helpers.js';
import { installDeployment, packWorkspace } from '../helpers/workspace-pack.js';
import { EXPECTED_OUTPUT, assertOutput, runExample } from '../helpers/package-examples.js';

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8'));

async function packedFiles() {
  const { stdout } = await run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: REPO,
    maxBuffer: 64 << 20,
  });
  const [entry] = JSON.parse(stdout);
  return new Set(entry.files.map((f) => f.path));
}

/** Every file a conditional-exports value names (strings, nested conditions). */
function exportTargets(value, out = []) {
  if (typeof value === 'string') out.push(value.replace(/^\.\//, ''));
  else if (value && typeof value === 'object') for (const v of Object.values(value)) exportTargets(v, out);
  return out;
}

/** Relative module specifiers a plain-JS launcher imports, resolved to package paths. */
function relativeImports(file) {
  const source = readFileSync(path.join(REPO, file), 'utf8');
  return [...source.matchAll(/(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']+)'/g)].map((m) =>
    path.posix.join(path.posix.dirname(file), m[1]),
  );
}

test('npm pack contains the compiled engine, its launchers, exports and runtime templates', async () => {
  const files = await packedFiles();
  const missing = (list) => list.filter((f) => !files.has(f));

  assert.ok(files.has('package.json'));
  assert.ok(files.has('dist/.build-stamp'), 'the build stamp ships (launchers refuse a dist/ without one)');
  assert.deepEqual(missing(exportTargets(manifest.exports)), [], 'every exported file is in the tarball');
  const bins = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin);
  assert.deepEqual(missing(bins), [], 'the bin is in the tarball');
  for (const launcher of ['src/cli/foliwake.js', 'src/cdn/setup.js']) {
    assert.ok(files.has(launcher), launcher);
    assert.deepEqual(missing(relativeImports(launcher)), [], `${launcher} imports only packed files`);
  }
  assert.deepEqual(missing(relativeImports('src/bootstrap/launch.js')), []);
  // Entry points the launchers load (loadEngine('cli/main.js'), loadEngine('cdn/cache-setup.js') after
  // loadEngine('cli/default-config.js')).
  assert.deepEqual(missing(['dist/cli/main.js', 'dist/cli/default-config.js', 'dist/cdn/cache-setup.js']), []);
  // The thread that checks whole files is started by its file name (src/files/check-pool/pool.ts): no import names it.
  assert.deepEqual(missing(['dist/files/check-pool/worker.js']), []);
  // The dashboard bundle and the Varnish templates the engine reads at run time.
  assert.ok(
    [...files].some((f) => f.startsWith('dist/admin-ui/') && f.endsWith('index.html')),
    'dashboard bundle',
  );
  assert.deepEqual(missing(['config/varnish/default.vcl.template', 'config/varnish/sites.vcl.template']), []);
  // `create` is @foliwake/cli's (create-foliwake, a dependency): no project writer, starters or React here.
  const writer = [...files].filter((f) => /^(dist\/create|dist\/vendor|starters)\//.test(f));
  assert.deepEqual(writer, [], 'no copy of create-foliwake in the tarball');
  // The faces of the sign-in and /device pages with their licences, and the mark (src/shared/page-assets.ts).
  const pageAssets = [
    'newsreader-latin-opsz-normal.woff2',
    'newsreader.LICENSE.txt',
    'schibsted-grotesk-latin-wght-normal.woff2',
    'schibsted-grotesk.LICENSE.txt',
    'foliwake-mark-on-light.svg',
    'foliwake-mark-on-dark.svg',
  ];
  assert.deepEqual(missing(pageAssets.map((file) => `dist/page-assets/${file}`)), [], 'the page assets');
});

test('npm pack leaves out repository-only material', async () => {
  const files = [...(await packedFiles())];
  const unexpected = files.filter(
    (f) =>
      f.endsWith('.map') ||
      (f.startsWith('src/') && f.endsWith('.ts')) ||
      /^(test|docs|website|plugins|examples|content|bench|tools|admin-ui|\.claude|\.github)\//.test(f) ||
      ['tsconfig.json', 'pnpm-lock.yaml', 'CLAUDE.md', 'docker-compose.yml'].includes(f),
  );
  assert.deepEqual(unexpected, []);
  // No tsconfig.json in the tarball: the launchers treat the installed
  // package as a runtime layout and only require dist/ with its stamp.
  assert.ok(!files.includes('tsconfig.json'));
});

test('the storage library packs its built dist/ (stamp, manifest, declarations) and nothing repository-only', async () => {
  const { stdout } = await run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: path.join(REPO, 'packages/versioned-repository'),
    maxBuffer: 64 << 20,
  });
  const files = new Set(JSON.parse(stdout)[0].files.map((f) => f.path));
  for (const f of [
    'package.json',
    'LICENSE',
    'README.md',
    'dist/.build-stamp',
    'dist/.build-manifest.json',
    'dist/store/index.js',
    'dist/store/index.d.ts',
    'dist/canonical.js',
    'dist/instrumentation.js',
  ])
    assert.ok(files.has(f), f);
  // R3 P4: the documentation and runnable examples ship with the library.
  for (const f of [
    'docs/quickstart-store.md',
    'examples/store-basics.mjs',
    'examples/conditional-update.mjs',
    'examples/read-site-history.mjs',
    'docs/tutorial-read-a-foliwake-site.md',
    'dist/store/filesystem.js',
    'dist/foliwake-records/reader.js',
  ])
    assert.ok(files.has(f), f);
  const library = JSON.parse(readFileSync(path.join(REPO, 'packages/versioned-repository/package.json'), 'utf8'));
  assert.deepEqual(
    exportTargets(library.exports).filter((f) => !files.has(f)),
    [],
    'every exported file is in the tarball',
  );
  assert.deepEqual(
    [...files].filter((f) => f.endsWith('.map') || f.startsWith('src/') || f === 'tsconfig.json'),
    [],
  );
});

// A strict TypeScript plugin in `project` that imports the plugin API types from the installed engine: the
// engine's declarations re-export @foliwake/plugin-api, which the installation must provide.
async function typecheckInstalledPluginApi(project) {
  const dir = path.join(project, 'ts-plugin');
  await mkdir(dir);
  const compilerOptions = {
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    target: 'ES2023',
    lib: ['ES2023'],
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: false,
    noEmit: true,
    types: ['node'],
    typeRoots: [path.join(REPO, 'node_modules', '@types')],
  };
  await writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions, include: ['plugin.ts'] }));
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'ts-plugin', private: true, type: 'module' }));
  const plugin = [
    "import { PLUGIN_API_VERSION, type PluginDescriptor, type SourceSession } from 'foliwake/plugin-api';",
    "export const apiVersion: PluginDescriptor['apiVersion'] = PLUGIN_API_VERSION;",
    "export type Close = SourceSession['close'];",
  ];
  await writeFile(path.join(dir, 'plugin.ts'), `${plugin.join('\n')}\n`);
  const tsc = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
  await run(process.execPath, [tsc, '-p', dir], { cwd: dir });
}

// `page check` of a page that links a good indexed file, then the same file with a damaged last block.
async function checksIndexedFiles(bin, dir, env) {
  const source = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } };
  const storage = { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-unused' };
  const hosts = { liveHosts: ['indexed.localhost'], previewBaseHost: 'preview.indexed.localhost' };
  const code = { root: '.', repository: null };
  const site = { id: 'indexed', code, sources: [source], storage, stateDir: './.foliwake', ...hosts };
  const config = { version: 1, sites: [{ ...site, files: { allow: ['indexed'] } }] };
  const page = '---\nid: games\npath: /\ntitle: Games\n---\n\n# Games\n\n[Games](./games.fwix)\n';
  const good = await indexedFile();
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await writeFile(path.join(dir, 'foliwake.config.json'), JSON.stringify(config));
  await writeFile(path.join(dir, 'content', 'index.md'), page);
  await writeFile(path.join(dir, 'content', 'games.fwix'), good);
  await run(bin, ['config', 'trust'], { cwd: dir, env });
  // The folder has no components, which is an error of its own: only the file's problem is looked at.
  const check = async () => {
    const done = await run(bin, ['page', 'check'], { cwd: dir, env, timeout: 25_000 }).catch((error) => error);
    assert.ok(!done.killed, 'the command did not end after the check');
    assert.match(done.stdout, /1 page\(s\) checked/);
    return done.stdout;
  };
  assert.doesNotMatch(await check(), /CONTENT_DATA/);
  await writeFile(path.join(dir, 'content', 'games.fwix'), withBrokenTail(good));
  assert.match(await check(), /CONTENT_DATA_INVALID/);
}

const optIn = process.env.FOLIWAKE_PACK_TEST === '1';
test(
  'packed engine installed outside the repository runs its bin (offline install)',
  {
    skip: optIn ? false : 'opt-in: FOLIWAKE_PACK_TEST=1 (packs, installs offline from the pnpm store)',
    timeout: 300_000,
  },
  async (t) => {
    const work = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-engine-pack-')));
    t.after(() => rm(work, { recursive: true, force: true }));
    assert.ok(!work.startsWith(REPO + path.sep), 'outside the repository');
    // EXPERIMENTAL tarball installation: the engine and its three shipped connectors,
    // `pnpm pack`ed, with overrides for the unpublished names (test/helpers/workspace-pack.js).
    const tarballs = await packWorkspace(path.join(work, 'tarballs'));
    const project = path.join(work, 'deployment');
    await installDeployment(project, 'engine-deployment', tarballs);
    const installed = await realpath(path.join(project, 'node_modules', 'foliwake'));
    assert.ok(installed.startsWith(project + path.sep), 'a copy inside the deployment, not a link to the repository');
    const env = { ...process.env, NODE_NO_WARNINGS: '1' };
    delete env.FOLIWAKE_PLUGINS;
    delete env.FOLIWAKE_CONFIG; // the created project and the dev site are found by their folder
    env.FOLIWAKE_CONFIG_DIR = path.join(work, 'user-config'); // sign-ins and trusted configurations of this test only
    const { stdout } = await run(
      path.join(project, 'node_modules', '.bin', 'foliwake'),
      ['source', 'plugins', '--json'],
      { cwd: project, env },
    );
    const listed = JSON.parse(stdout);
    assert.equal(listed.apiVersion, 1);
    assert.deepEqual(listed.problems, []);
    assert.deepEqual(
      listed.plugins.map((p) => [p.id, p.origin]),
      [
        ['local-markdown', 'bundled'],
        ['drupal', 'shipped'],
        ['git-markdown', 'shipped'],
        ['google-docs', 'shipped'],
        ['google-drive-markdown', 'shipped'],
      ],
      'the installed engine default selects its shipped connectors',
    );
    // The commands on oclif and core, from the installed package.
    const bin = path.join(project, 'node_modules', '.bin', 'foliwake');
    assert.deepEqual(JSON.parse((await run(bin, ['whoami', '--json'], { cwd: project, env })).stdout), {
      server: null,
      principal: 'operator:cli',
      installation: true,
      memberships: [],
    });
    assert.match((await run(bin, ['site', 'status', '--help'], { cwd: project, env })).stdout, /core sites\.status/);
    const api = await import(path.join(installed, 'dist', 'sources', 'plugin-api.js'));
    assert.equal(api.PLUGIN_API_VERSION, 1);
    await typecheckInstalledPluginApi(project);
    // R3 P1: the installed engine resolves the storage library inside the deployment, as one module
    // instance, and its launcher check (stamps, artifact manifests) passes in this runtime layout.
    const library = await realpath(
      path.dirname(
        createRequire(path.join(installed, 'package.json')).resolve('@foliwake/versioned-repository/package.json'),
      ),
    );
    assert.ok(library.startsWith(project + path.sep), `the library resolved inside the deployment: ${library}`);
    const viaPackage = await import(path.join(library, 'dist', 'store', 'index.js'));
    const viaEngine = await import(path.join(installed, 'dist', 'store', 'errors.js'));
    assert.equal(viaEngine.StoreError, viaPackage.StoreError, 'one StoreError class in the installed engine');
    const { staleReason } = await import(path.join(installed, 'src', 'bootstrap', 'stamp.js'));
    assert.equal(staleReason(), null);

    // `foliwake create` from the installed package: create-foliwake (with its starters and vendored React) is
    // installed with the engine, and the new project passes `page check` there (no Git step: this machine's
    // identity is not assumed).
    for (const template of ['minimal', 'examples']) {
      const react = template === 'examples';
      const folder = `created-${template}`;
      const flags = [...(react ? ['--react'] : []), '--no-git', '--no-connect', '--no-interactive'];
      const args = ['create', folder, '--template', template, ...flags];
      const created = await run(bin, args, { cwd: work, env });
      const shown = `Created ${folder} \\(template ${template}${react ? ', React' : ''}, create-foliwake \\d`;
      assert.match(created.stdout, new RegExp(shown));
      const files = readdirSync(path.join(work, folder), { recursive: true }).map(String);
      const workflow = path.join('.github', 'workflows', 'production.yml');
      const dotfiles = files.includes('.gitignore') && files.includes(workflow) && !files.includes('_gitignore');
      assert.ok(dotfiles, files.join(', '));
      assert.equal(
        files.includes(path.join('scripts', 'vendor', 'react.js')),
        react,
        'the vendored React with --react',
      );
      const check = await run(bin, ['page', 'check'], { cwd: path.join(work, folder), env });
      assert.match(check.stdout, /page\(s\) checked: 0 error\(s\), 0 warning\(s\)\./);
    }

    // The thread that checks an indexed file starts from the installed package, and the command ends after it.
    await checksIndexedFiles(bin, path.join(work, 'indexed'), env);

    // R3 P4: the library's examples run from the installed package (its own name resolves to itself).
    for (const name of Object.keys(EXPECTED_OUTPUT))
      assertOutput(name, await runExample(path.join(library, 'examples', name), project));

    // `dev --watch` from the installed package: Chokidar comes from the deployment's own
    // node_modules (a runtime dependency of the tarball), and a code edit reloads.
    const installedManifest = JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8'));
    assert.equal(installedManifest.engines.node, '>=22.22');
    assert.equal(installedManifest.dependencies.chokidar, manifest.dependencies.chokidar);
    const [major, minor] = process.versions.node.split('.').map(Number);
    assert.ok(major > 22 || (major === 22 && minor >= 22), `this run uses node ${process.version} (engines >=22.22)`);
    // Resolved the way the installed engine resolves it (pnpm puts it next to the package).
    const chokidarDir = await realpath(
      path.dirname(createRequire(path.join(installed, 'package.json')).resolve('chokidar')),
    );
    assert.ok(chokidarDir.startsWith(project + path.sep), `chokidar resolved inside the deployment: ${chokidarDir}`);
    assert.equal(
      JSON.parse(readFileSync(path.join(chokidarDir, 'package.json'), 'utf8')).version,
      manifest.dependencies.chokidar,
    );
    const site = path.join(work, 'site');
    for (const dir of ['content', 'components', 'scripts', 'styles'])
      await cp(path.join(REPO, dir), path.join(site, dir), { recursive: true });
    // `dev` finds ./foliwake.config.json in its folder (no --config, no FOLIWAKE_CONFIG).
    await writeFile(
      path.join(site, 'foliwake.config.json'),
      JSON.stringify({
        version: 1,
        sites: [
          {
            id: 'packed',
            code: { root: '.', repository: null },
            sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
            storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-unused' },
            stateDir: './.foliwake',
            liveHosts: ['packed.localhost'],
            previewBaseHost: 'preview.packed.localhost',
          },
        ],
      }),
    );
    const devEnv = { ...env };
    delete devEnv.FOLIWAKE_CONFIG;
    // A found configuration is used only once trusted on this computer.
    assert.match((await run(bin, ['config', 'trust'], { cwd: site, env })).stdout, /Trusted on this computer/);
    const child = spawn(path.join(project, 'node_modules', '.bin', 'foliwake'), ['dev', '--watch', '--port', '0'], {
      cwd: site,
      env: devEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      let output = '';
      const origin = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`installed dev --watch did not start: ${output}`)), 30_000);
        const onData = (chunk) => {
          output += chunk;
          const url = /Working files: (http:\/\/127\.0\.0\.1:\d+)\//.exec(output)?.[1];
          if (url && /Press Ctrl\+C/.test(output)) {
            clearTimeout(timer);
            resolve(url);
          }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
      });
      assert.match(output, /code watching: (polling|native events) \(/);
      assert.match(output, /Configuration: \.\/foliwake\.config\.json \(found in this folder/);
      const reload = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no reload event after a CSS edit: ${output}`)), 15_000);
        const req = http.get(`${origin}/_dev/events`, (res) => {
          let buffer = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buffer += chunk;
            if (buffer.includes('event: hello') && !req.edited) {
              req.edited = true;
              writeFile(
                path.join(site, 'styles', 'styles.css'),
                `${readFileSync(path.join(site, 'styles', 'styles.css'), 'utf8')}\n/* packed edit */\n`,
              ).catch(reject);
            }
            const block = /event: reload\ndata: (.*)\n/.exec(buffer);
            if (block) {
              clearTimeout(timer);
              req.destroy();
              resolve(JSON.parse(block[1]));
            }
          });
        });
        req.on('error', () => {});
      });
      assert.deepEqual(reload.files, ['styles/styles.css']);
    } finally {
      child.kill('SIGINT');
      await exited;
    }
  },
);
