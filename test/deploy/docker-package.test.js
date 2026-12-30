// Static checks of the one-command Docker image (deploy/docker) and its workflow: pinned,
// self-contained build inputs; loopback-only defaults; no secrets in files that go into images
// or Git. The image itself is exercised by deploy/docker/smoke-test.mjs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import YAML from 'yaml';

import { ENGINE_LIBRARIES, LIBRARY_PACKAGES } from '../../src/bootstrap/stamp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFile(path.join(ROOT, p), 'utf8');

test('Dockerfile: no earlier foliwake-demo images, base pinned by digest, Node per engines', async () => {
  const dockerfile = (await read('deploy/docker/Dockerfile')).replace(/^#.*$/gm, '');
  assert.doesNotMatch(dockerfile, /foliwake-demo/);
  const base = /^ARG NODE_IMAGE=(\S+)$/m.exec(dockerfile)?.[1];
  assert.match(base, /^node:22\.(\d+)\.\d+-bookworm-slim@sha256:[0-9a-f]{64}$/);
  assert.ok(Number(/^node:22\.(\d+)/.exec(base)[1]) >= 22, 'Node >= 22.22 (package.json engines)');
  for (const from of dockerfile.match(/^FROM .*/gm)) assert.match(from, /^FROM \$\{NODE_IMAGE\} AS \w+$/);
  assert.match(dockerfile, /pnpm install --frozen-lockfile/);
  assert.match(dockerfile, /corepack prepare pnpm@10\.33\.0/);
  assert.doesNotMatch(dockerfile, /^(ENV|ARG) .*(SECRET|PASSWORD|TOKEN)=/m, 'no credentials in build args or environment');
});

test('plugin registry: the engine default selects every shipped connector (Drupal, Git Markdown, Google Docs, Google Drive Markdown); the image copies it, the workspace packages and their LICENSE', async () => {
  const registry = JSON.parse(await read('foliwake.plugins.json'));
  const shippedIds = ['drupal', 'git-markdown', 'google-docs', 'google-drive-markdown'];
  assert.deepEqual(registry.plugins, shippedIds.map((shipped) => ({ shipped })));
  const engine = JSON.parse(await read('package.json'));
  for (const shipped of registry.plugins.map((p) => p.shipped)) {
    const pkg = JSON.parse(await read(`plugins/${shipped}/package.json`));
    assert.equal(pkg.name, `@foliwake/${shipped}`);
    assert.equal(engine.dependencies[pkg.name], 'workspace:*', `${pkg.name} is an engine workspace dependency`);
    assert.equal(pkg.license, 'Apache-2.0');
    assert.ok(pkg.files.includes('LICENSE'), `${pkg.name} packs its LICENSE`);
    assert.equal(await read(`plugins/${shipped}/LICENSE`), await read('LICENSE'));
  }
  assert.ok(engine.files.includes('foliwake.plugins.json') && engine.files.includes('LICENSE'));
  const dockerfile = await read('deploy/docker/Dockerfile');
  assert.match(dockerfile, /^COPY foliwake\.plugins\.json LICENSE \.\/$/m);
  assert.match(dockerfile, /^COPY --from=build \/prod\/plugins plugins$/m);
  assert.doesNotMatch(dockerfile, /ln -s/, 'pnpm links the workspace packages; no manual links');
});

// packages/<dir>/package.json of every workspace library: name → { dir, manifest }.
async function workspaceLibraries() {
  const libraries = new Map();
  for (const entry of await readdir(path.join(ROOT, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = JSON.parse(await read(`packages/${entry.name}/package.json`));
    libraries.set(manifest.name, { dir: `packages/${entry.name}`, manifest });
  }
  return libraries;
}

const workspaceDependencies = (manifest) =>
  Object.entries(manifest.dependencies ?? {})
    .filter(([, spec]) => spec === 'workspace:*')
    .map(([name]) => name);

test('library packages: dependsOn in stamp.js matches each package.json; the engine set is the closure of the engine dependencies', async () => {
  const libraries = await workspaceLibraries();
  for (const library of LIBRARY_PACKAGES) {
    const workspace = libraries.get(library.name);
    assert.ok(workspace, `${library.name} is a workspace package`);
    assert.deepEqual([...library.dependsOn].sort(), workspaceDependencies(workspace.manifest).sort(), `${library.name} dependsOn`);
  }
  // From the package manifests alone, not from stamp.js: what the engine needs at runtime.
  const needed = new Set();
  const visit = (name) => {
    if (needed.has(name) || !libraries.has(name)) return;
    needed.add(name);
    for (const dependency of workspaceDependencies(libraries.get(name).manifest)) visit(dependency);
  };
  for (const name of workspaceDependencies(JSON.parse(await read('package.json')))) visit(name);
  assert.deepEqual(ENGINE_LIBRARIES.map((library) => library.name).sort(), [...needed].sort());
  assert.deepEqual(
    ENGINE_LIBRARIES.map((library) => library.name),
    LIBRARY_PACKAGES.map((library) => library.name).filter((name) => needed.has(name)),
    'in build order',
  );
});

test('Dockerfile: the image copies exactly the library packages the engine freshness check requires (ENGINE_LIBRARIES)', async () => {
  const dockerfile = (await read('deploy/docker/Dockerfile')).replace(/\\\n/g, '');
  // The build stage computes the list from stamp.js; run that same command against this checkout.
  const command = /^RUN node --input-type=module -e '([^']+)' > \/tmp\/engine-libraries$/m.exec(dockerfile.replace(/\s*&&.*$/gm, ''))?.[1];
  assert.ok(command, 'the build stage writes the list from src/bootstrap/stamp.js to /tmp/engine-libraries');
  assert.match(command, /import\("\/src\/src\/bootstrap\/stamp\.js"\)/);
  const script = command.replace('/src/src/bootstrap/stamp.js', path.join(ROOT, 'src/bootstrap/stamp.js'));
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT });
  const libraries = await workspaceLibraries();
  assert.deepEqual(stdout.trim().split('\n'), ENGINE_LIBRARIES.map((library) => libraries.get(library.name).dir));
  assert.match(dockerfile, /for library in \$\(cat \/tmp\/engine-libraries\); do/);
  assert.equal(dockerfile.match(/for library in /g).length, 1, 'no hand-written list of library packages');
  assert.match(dockerfile, /cp -R \$library\/package\.json \$library\/dist \$library\/LICENSE \$library\/README\.md \/prod\/\$library\/ \|\| exit 1;/, 'a failed copy stops the build');
  assert.match(dockerfile, /^COPY --from=build \/prod\/packages packages$/m);
  for (const library of ENGINE_LIBRARIES) {
    const { dir } = libraries.get(library.name);
    for (const file of ['LICENSE', 'README.md']) await access(path.join(ROOT, dir, file));
  }
});

test('Dockerfile: the runtime stage copies every path the engine package ships (package.json "files")', async () => {
  const dockerfile = await read('deploy/docker/Dockerfile');
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
  const sources = new Set();
  for (const [, list] of runtime.matchAll(/^COPY (?:--from=\S+ )?(.+) \S+$/gm)) {
    for (const source of list.split(' ')) {
      // `/src/dist` of the build stage is the repository's dist.
      sources.add(source.replace(/^\/src\//, '').replace(/\/$/, ''));
    }
  }
  const { files } = JSON.parse(await read('package.json'));
  for (const entry of files) {
    if (entry.startsWith('!')) continue;
    const name = entry.replace(/\/$/, '');
    assert.ok(sources.has(name), `the runtime stage copies ${name} (package.json "files")`);
  }
});

test('Dockerfile: the build checks that the engine files of code releases are in place (check-engine-files.mjs)', async () => {
  // Without site-kit/ every code release on the image failed (ENOENT site-kit/block-kit.js): sites.create
  // ended "unknown: INTERNAL" after its revision was served. Docker itself enforces the copy and
  // .dockerignore through this step; the build fails without them.
  const dockerfile = await read('deploy/docker/Dockerfile');
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
  const mount = 'RUN --mount=type=bind,source=deploy/docker/check-engine-files.mjs,target=/tmp/check-engine-files.mjs \\';
  const command = '    node /tmp/check-engine-files.mjs /app/dist/blocks/site-kit.js';
  assert.ok(runtime.includes(`${mount}\n${command}\n`), 'the runtime stage runs the check');
  assert.ok(runtime.indexOf('COPY site-kit site-kit') < runtime.indexOf('check-engine-files.mjs'), 'the check runs after the copy');
});

test('check-engine-files.mjs passes on this checkout\'s build and fails, naming the files, when site-kit/ lacks one', async () => {
  const script = path.join(ROOT, 'deploy/docker/check-engine-files.mjs');
  const run = promisify(execFile);
  const { stdout } = await run(process.execPath, [script, path.join(ROOT, 'dist/blocks/site-kit.js')]);
  assert.match(stdout, /Engine files present in .*site-kit: block-kit\.js, lit-html\.js, block-1\.schema\.json/);

  // The same build seen from another engine root (links, kept as links) whose site-kit/ has only the kit.
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-engine-files-'));
  try {
    await symlink(path.join(ROOT, 'dist'), path.join(root, 'dist'));
    await symlink(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'));
    await mkdir(path.join(root, 'site-kit'));
    await copyFile(path.join(ROOT, 'site-kit/block-kit.js'), path.join(root, 'site-kit/block-kit.js'));
    const args = ['--preserve-symlinks', script, path.join(root, 'dist/blocks/site-kit.js')];
    const failure = await run(process.execPath, args).then(() => null, (error) => error);
    assert.ok(failure, 'the check fails');
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /Engine files for site code are missing/);
    assert.match(failure.stderr, /lit-html\.js \(ENOENT\)/);
    assert.doesNotMatch(failure.stderr, /^ {2}block-kit\.js/m, 'the kit that is there is not named');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('Dockerfile: one command, one port, one volume; no setup wizard', async () => {
  const dockerfile = await read('deploy/docker/Dockerfile');
  assert.match(dockerfile, /^ENTRYPOINT \["tini", "--", "foliwake"\]$/m);
  assert.match(dockerfile, /^CMD \["server"\]$/m);
  assert.match(dockerfile, /^VOLUME \["\/data"\]$/m);
  assert.match(dockerfile, /^EXPOSE 8080$/m);
  assert.match(dockerfile, /FOLIWAKE_LISTEN_HOST=0\.0\.0\.0/);
  assert.match(dockerfile, /^USER node$/m);
  // No `/site` folder of a demo setup; the engine's `site-kit/` (code releases need it) is not one.
  assert.doesNotMatch(dockerfile, /foliwake-setup|\/secrets|\/site(?![\w-])|starter/);
});

test("Dockerfile: the server's configuration is a default; an empty /data can be looked into", async () => {
  const dockerfile = await read('deploy/docker/Dockerfile');
  assert.match(dockerfile, /^ +FOLIWAKE_DEFAULT_CONFIG=\/data\/foliwake\.config\.json \\$/m);
  assert.doesNotMatch(dockerfile, /FOLIWAKE_CONFIG=/, 'FOLIWAKE_CONFIG is for the person who runs the container');
  // Any user id can tell that there is no configuration; the server makes the folder 0700 at its start.
  assert.match(dockerfile, /chmod 0711 \/data/);
});

test('Dockerfile: which build it is comes last, as version.json and the same labels; a development build by default', async () => {
  const dockerfile = await read('deploy/docker/Dockerfile');
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
  const given = [...dockerfile.matchAll(/^ARG (ENGINE_\w+)=(.*)$/gm)].map(([, name, value]) => [name, value]);
  const names = ['ENGINE_KIND', 'ENGINE_COMMIT', 'ENGINE_POSITION', 'ENGINE_RELEASE', 'ENGINE_RELEASE_POSITION'];
  assert.deepEqual(given, [['ENGINE_KIND', 'development'], ...names.slice(1).map((name) => [name, ''])]);
  const labels = [...runtime.matchAll(/dev\.foliwake\.engine\.([\w-]+)="\$\{(ENGINE_\w+)\}"/g)];
  assert.deepEqual(labels.map(([, , name]) => name), names);
  assert.deepEqual(
    labels.map(([, label]) => label),
    names.map((name) => name.replace('ENGINE_', '').toLowerCase().replace('_', '-')),
  );
  // A layer above them is the same for every commit: a cache keeps it.
  const first = runtime.indexOf('ARG ENGINE_KIND');
  assert.ok(runtime.lastIndexOf('\nCOPY ') < first, 'every copy comes before the arguments');
  assert.deepEqual(runtime.slice(first).match(/^RUN .*$/gm), [
    'RUN --mount=type=bind,source=deploy/docker/write-version.mjs,target=/tmp/write-version.mjs \\',
  ]);
  assert.match(runtime, /^ {4}node \/tmp\/write-version\.mjs \/app && foliwake --version$/m);
});

test('image workflow: a published image gets its identity from the full history; any other build claims none', async () => {
  const { build, publish } = YAML.parse(await read('.github/workflows/docker-image.yml')).jobs;
  const stepOf = (job, action) => job.steps.find((step) => step.uses?.startsWith(`${action}@`));
  assert.equal(stepOf(publish, 'actions/checkout').with['fetch-depth'], 0);
  const engine = publish.steps.find((step) => step.id === 'engine');
  assert.match(engine.run, /node tools\/engine-identity\.mjs "\$BUILD" "\$REF_NAME"/);
  assert.equal(engine.env.BUILD, "${{ steps.ref.outputs.kind == 'main' && 'main' || 'release' }}");
  const push = stepOf(publish, 'docker/build-push-action');
  assert.equal(push.with['build-args'], '${{ steps.engine.outputs.arguments }}');
  assert.ok(publish.steps.indexOf(engine) < publish.steps.indexOf(push));
  assert.equal(stepOf(build, 'docker/build-push-action').with['build-args'], undefined);
});

test('compose: a thin optional example around the same image, loopback by default', async () => {
  const compose = YAML.parse(await read('deploy/docker/compose.yaml'), { merge: true });
  // The server, and Jaeger only in the optional `observability` profile (next test).
  assert.deepEqual(Object.keys(compose.services), ['foliwake', 'jaeger']);
  assert.deepEqual(Object.entries(compose.services).filter(([, service]) => !service.profiles).map(([name]) => name), ['foliwake']);
  const s = compose.services.foliwake;
  assert.match(s.image, /ghcr\.io\/foliwake\/foliwake/);
  assert.deepEqual(s.volumes, ['data:/data']);
  assert.deepEqual(s.ports, ['${FOLIWAKE_BIND:-127.0.0.1}:${FOLIWAKE_HOST_PORT:-8080}:8080']);
  assert.ok(s.security_opt.includes('no-new-privileges:true'));
  assert.equal(s.read_only, true);
  const text = await read('deploy/docker/compose.yaml');
  assert.doesNotMatch(text, /env_file|SECRET_ACCESS_KEY|PASSWORD|TOKEN/, 'no credentials in compose');
});

test('compose, profile observability: Jaeger v2 pinned, UI on loopback only, OTLP never published, no secrets; the override points the server at it', async () => {
  const compose = YAML.parse(await read('deploy/docker/compose.yaml'), { merge: true });
  const jaeger = compose.services.jaeger;
  assert.deepEqual(jaeger.profiles, ['observability']);
  assert.match(jaeger.image, /^jaegertracing\/jaeger:2\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(jaeger.ports, ['127.0.0.1:${JAEGER_UI_PORT:-16686}:16686'], 'only the UI, only on loopback');
  for (const port of jaeger.ports) assert.doesNotMatch(String(port), /4317|4318/);
  assert.deepEqual(jaeger.expose, ['4318'], 'OTLP/HTTP on the compose network only');
  assert.equal(jaeger.read_only, true);
  assert.ok(jaeger.security_opt.includes('no-new-privileges:true'));
  assert.deepEqual(jaeger.command, ['--config=file:/etc/jaeger/${JAEGER_CONFIG:-memory}.yaml']);
  assert.ok(jaeger.volumes.includes('./jaeger:/etc/jaeger:ro'));
  assert.ok(Object.hasOwn(compose.volumes, 'jaeger-data'));
  assert.equal(compose.services.foliwake.environment.OTEL_EXPORTER_OTLP_ENDPOINT, '${OTEL_EXPORTER_OTLP_ENDPOINT:-}', 'no export unless asked for');
  for (const name of ['memory', 'badger']) {
    const config = YAML.parse(await read(`deploy/docker/jaeger/${name}.yaml`));
    assert.deepEqual(Object.keys(config.receivers.otlp.protocols), ['http'], `${name}: OTLP/HTTP only`);
    assert.equal(config.receivers.otlp.protocols.http.endpoint, '0.0.0.0:4318');
    assert.equal(config.extensions.jaeger_query.http.endpoint, '0.0.0.0:16686');
    assert.equal(config.service.telemetry.traces.level, 'none');
  }
  assert.match(YAML.parse(await read('deploy/docker/jaeger/memory.yaml')).extensions.jaeger_storage.backends.traces.memory.max_traces, /JAEGER_MAX_TRACES/);
  const override = YAML.parse(await read('deploy/docker/compose.observability.yaml'));
  assert.deepEqual(Object.keys(override.services), ['foliwake']);
  assert.deepEqual(override.services.foliwake.environment, {
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://jaeger:4318',
    FOLIWAKE_TRACE_URL_TEMPLATE: 'http://127.0.0.1:${JAEGER_UI_PORT:-16686}/trace/{traceId}',
  });
  assert.equal(compose.services.foliwake.environment.FOLIWAKE_TRACE_URL_TEMPLATE, '${FOLIWAKE_TRACE_URL_TEMPLATE:-}', 'no trace link unless asked for');
  for (const file of ['deploy/docker/compose.yaml', 'deploy/docker/compose.observability.yaml', 'deploy/docker/jaeger/memory.yaml', 'deploy/docker/jaeger/badger.yaml']) {
    assert.doesNotMatch(await read(file), /env_file|SECRET_ACCESS_KEY|PASSWORD|TOKEN|OTEL_EXPORTER_OTLP_HEADERS/, `${file}: no credentials`);
  }
});

test('image workflow: actions pinned by commit; only the publish job may write packages, never for pull requests', async () => {
  const workflow = YAML.parse(await read('.github/workflows/docker-image.yml'));
  const { build, publish } = workflow.jobs;
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(build.permissions, { contents: 'read' });
  assert.deepEqual(publish.permissions, { contents: 'read', packages: 'write' });
  assert.equal(publish.if, "github.event_name != 'pull_request' && vars.IMAGE_PUBLISH_ENABLED == 'true'");
  assert.equal(build.if, "github.event_name == 'pull_request' || vars.IMAGE_PUBLISH_ENABLED != 'true'");
  for (const job of [build, publish]) for (const step of job.steps) if (step.uses) assert.match(step.uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/, `${step.uses} pinned by commit`);
  assert.equal(build.steps.find((step) => step.uses?.startsWith('docker/build-push-action@')).with.push, false);
  assert.ok(!build.steps.some((step) => step.uses?.startsWith('docker/login-action@')), 'the build job never signs in');
  const push = publish.steps.find((step) => step.uses?.startsWith('docker/build-push-action@'));
  assert.equal(push.with.platforms, 'linux/amd64,linux/arm64');
  assert.equal(push.if, "steps.ref.outputs.kind != 'none'");
});

test('.dockerignore keeps local state, secrets and other deployments out of the build context', async () => {
  const ignore = (await read('.dockerignore')).split('\n');
  for (const entry of ['**/node_modules', '**/.foliwake', '**/.env', '.git', 'dist', 'deploy/hosted-demo']) assert.ok(ignore.includes(entry), entry);
});
