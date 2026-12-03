// `foliwake docker` (src/docker/) against a fake engine (fake-docker.js): names, the Compose
// version gate, discovery by labels, port choice, the settings files (.env 0600), secrets kept out
// of compose.yaml, output and docker arguments, and the refusals of a run without a terminal.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { DockerFailure, DockerUsageError } from '../../dist/docker/context.js';
import { checkEngine, composeVersion } from '../../dist/docker/engine.js';
import { chooseInstance, discoverInstances, instanceNameProblem } from '../../dist/docker/instance.js';
import { runInstall } from '../../dist/docker/install.js';
import { runLifecycle, runLink, translatePortError } from '../../dist/docker/lifecycle.js';
import { firstFreePort, portsInUse } from '../../dist/docker/ports.js';
import { instanceStatus, listLines, statusLines, summarize } from '../../dist/docker/report.js';
import { runRemove } from '../../dist/docker/remove.js';
import { parseEnv } from '../../dist/docker/env-block.js';
import { runConfigure, runUpdate } from '../../dist/docker/update.js';
import { FakeDocker, LINK, fakeContext } from './fake-docker.js';

const cleanups = [];
after(() => cleanups.forEach((fn) => fn()));
function context(options) {
  const made = fakeContext(options);
  cleanups.push(made.remove);
  return made;
}
const files = (made, name) => path.join(made.dir, 'docker', name);
const read = (made, name, file) => readFileSync(path.join(files(made, name), file), 'utf8');

test('instance names: the form of FOLIWAKE_ENVIRONMENT (lowercase, digits, dashes, 1–40)', () => {
  for (const good of ['foliwake', 'staging', 'a', 'blog-2', '0x', 'a'.repeat(40)]) assert.equal(instanceNameProblem(good), null, good);
  for (const bad of ['', 'Foliwake', '-a', 'a_b', 'a.b', 'a b', 'a'.repeat(41), '../x']) assert.match(instanceNameProblem(bad), /cannot name an instance/, bad);
});

test('the Compose version gate: at least 2.24; a missing engine or Compose is refused before anything else', async () => {
  assert.deepEqual(composeVersion('{"version":"v2.29.1"}'), [2, 29]);
  assert.deepEqual(composeVersion('{"version":"2.24.0-desktop.1"}'), [2, 24]);
  assert.deepEqual(composeVersion('{"version":"v5.5.0"}'), [5, 5]);
  assert.equal(composeVersion('not json'), null);
  for (const version of ['v2.24.0', 'v2.40.3', 'v5.5.0']) await checkEngine(context({ docker: new FakeDocker({ compose: version }) }).ctx);
  const old = context({ docker: new FakeDocker({ compose: 'v2.23.3' }) });
  await assert.rejects(checkEngine(old.ctx), (error) => {
    assert.ok(error instanceof DockerUsageError);
    assert.match(error.message, /2\.23 is too old: at least 2\.24/);
    return true;
  });
  await assert.rejects(checkEngine(context({ docker: new FakeDocker({ compose: null }) }).ctx), /Docker Compose v2/);
  await assert.rejects(checkEngine(context({ docker: new FakeDocker({ server: false }) }).ctx), /engine does not answer/);
});

test('discovery by labels: containers and volumes grouped by instance; a volume alone is "data only"; foreign projects are not instances', async () => {
  const docker = new FakeDocker();
  docker.addContainer({
    project: 'foliwake',
    env: ['FOLIWAKE_PUBLIC_ORIGIN=http://localhost:8080', 'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY=hidden-value'],
    ports: [{ port: 8080 }],
  });
  docker.addContainer({ project: 'foliwake', role: 'jaeger', ports: [{ port: 16686, containerPort: 16686 }] });
  docker.addVolume('foliwake_data', { 'dev.foliwake.instance': 'foliwake', 'dev.foliwake.role': 'data' });
  docker.addVolume('blog_data', { 'dev.foliwake.instance': 'blog', 'dev.foliwake.role': 'data' });
  docker.addContainer({ project: 'other', ours: false });
  const { ctx } = context({ docker });
  const instances = await discoverInstances(ctx);
  const shape = instances.map((i) => [i.name, i.containers.length, i.volumes.map((v) => v.name)]);
  assert.deepEqual(shape, [
    ['blog', 0, ['blog_data']],
    ['foliwake', 2, ['foliwake_data']],
  ]);
  const lines = listLines(instances.map(summarize));
  assert.match(lines[0], /^NAME\s+STATUS\s+ADDRESS\s+IMAGE\s+TRACES\s+DATA$/);
  assert.match(lines.find((l) => l.startsWith('blog')), /data only .* blog_data\s+\(removed; `foliwake docker install blog` reuses it\)/);
  assert.match(lines.find((l) => l.startsWith('foliwake')), /running, healthy\s+http:\/\/localhost:8080/);
  assert.ok(!JSON.stringify(instances).includes('hidden-value'), 'a secret of the container environment is never kept');
  assert.equal(instances[1].containers[0].env.storageKeySet, true);
});

test('choosing an instance: the named one, the only one; several without a terminal are refused with their names', async () => {
  const docker = new FakeDocker();
  docker.addContainer({ project: 'a' });
  const one = context({ docker });
  assert.equal((await chooseInstance(one.ctx, undefined)).name, 'a');
  await assert.rejects(chooseInstance(one.ctx, 'missing'), /no Foliwake instance "missing"/);
  await assert.rejects(chooseInstance(one.ctx, 'Bad'), /cannot name/);
  docker.addContainer({ project: 'b' });
  await assert.rejects(chooseInstance(context({ docker }).ctx, undefined), (error) => {
    assert.ok(error instanceof DockerUsageError);
    assert.match(error.message, /several Foliwake instances \(a, b\)/);
    return true;
  });
  const asking = context({ docker, interactive: true, answers: ['b'] });
  assert.equal((await chooseInstance(asking.ctx, undefined)).name, 'b');
  await assert.rejects(chooseInstance(context({ docker: new FakeDocker() }).ctx, undefined), /no Foliwake instance on this Docker engine/);
});

test('ports: the first free from 8080, skipping ports of other instances and ports something else listens on', async () => {
  const docker = new FakeDocker();
  docker.addContainer({ project: 'a', ports: [{ port: 8080 }] });
  const { ctx } = context({ docker, busy: [8081] });
  const used = portsInUse(await discoverInstances(ctx));
  assert.equal(used.get(8080), 'a');
  assert.equal(await firstFreePort(ctx, used, '127.0.0.1', 8080), 8082);
});

test('install without a terminal: files with labels, .env 0600 in a 0700 folder, pull, up --wait, the owner link', async () => {
  const made = context({ busy: [] });
  assert.equal(await runInstall(made.ctx, { ownerEmail: 'you@example.com' }), 0);
  const dir = files(made, 'foliwake');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(dir, '.env')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(dir, 'compose.yaml')).mode & 0o777, 0o644);
  const env = parseEnv(read(made, 'foliwake', '.env')).values;
  assert.equal(env.FOLIWAKE_HOST_PORT, '8080');
  assert.equal(env.FOLIWAKE_BIND, '127.0.0.1');
  assert.equal(env.FOLIWAKE_OWNER_EMAIL, 'you@example.com');
  assert.equal(env.FOLIWAKE_TRACES, 'none');
  const compose = read(made, 'foliwake', 'compose.yaml');
  assert.match(compose, /^name: foliwake$/m);
  assert.match(compose, /dev\.foliwake\.instance: foliwake/);
  assert.doesNotMatch(compose, /^ {2}jaeger:|^x-jaeger|jaeger-data/m, 'no Jaeger service, configs or volume without Jaeger traces');
  const verbs = made.docker.calls.map((call) => call.args.join(' '));
  assert.ok(verbs.some((v) => /^compose -p foliwake -f .* --env-file .*\.env --project-directory .* pull --quiet foliwake$/.test(v)));
  assert.ok(verbs.some((v) => / up -d --wait /.test(v)));
  assert.ok(made.out.includes('Foliwake is ready at http://localhost:8080/'));
  assert.ok(made.out.some((line) => line.includes(LINK)), 'the owner link is printed');
  assert.ok(!made.out.some((line) => line.startsWith('(browser)')), 'no browser without a terminal');
  assert.ok(made.out.some((line) => line.startsWith('Next: foliwake login http://localhost:8080')));
  const instances = await discoverInstances(made.ctx);
  assert.equal(instances[0].containers[0].role, 'server');
});

test('secrets: from the environment of install into .env only; never in compose.yaml, the output or a docker argument', async () => {
  const secret = 'S3cr3t+Value/xyz';
  const keyId = 'AKIAEXAMPLEKEY';
  const headers = 'x-api-key=otlp-header-secret';
  const made = context({ env: { FOLIWAKE_STORAGE_ACCESS_KEY_ID: keyId, FOLIWAKE_STORAGE_SECRET_ACCESS_KEY: secret, OTEL_EXPORTER_OTLP_HEADERS: headers } });
  const request = {
    name: 'prod',
    ownerEmail: 'you@example.com',
    storage: 's3',
    storageEndpoint: 'https://s3.example.com',
    traces: 'external',
    otlpEndpoint: 'https://otlp.example.com',
  };
  assert.equal(await runInstall(made.ctx, request), 0);
  const env = parseEnv(read(made, 'prod', '.env')).values;
  assert.equal(env.FOLIWAKE_STORAGE_SECRET_ACCESS_KEY, secret);
  assert.equal(env.FOLIWAKE_STORAGE_ACCESS_KEY_ID, keyId);
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, headers);
  const compose = read(made, 'prod', 'compose.yaml');
  const status = statusLines(await instanceStatus(made.ctx, (await discoverInstances(made.ctx))[0])).join('\n');
  assert.match(status, /S3 key\s+set/);
  assert.match(status, /headers: set/);
  for (const value of [secret, keyId, headers]) {
    assert.ok(!compose.includes(value), 'compose.yaml names variables only');
    assert.ok(!made.text().includes(value), 'never printed');
    assert.ok(!status.includes(value), 'status says only "set"');
    for (const call of made.docker.calls) {
      assert.ok(!call.args.join(' ').includes(value), `not an argument of docker ${call.args[0]}`);
      if (call.env) assert.ok(!Object.values(call.env).includes(value), 'compose gets them from .env, not from this process');
    }
  }
});

test('install without a terminal refuses, before writing anything, what it cannot decide', async () => {
  const refused = async (made, request, pattern) => {
    await assert.rejects(runInstall(made.ctx, request), (error) => error instanceof DockerUsageError && pattern.test(error.message));
    assert.ok(!made.docker.calls.some((call) => call.args.includes('up') || call.args.includes('pull')), 'nothing pulled or started');
  };
  await refused(context(), {}, /needs the owner account: pass --owner-email/);
  await refused(context(), { name: 'Bad_Name', ownerEmail: 'a@example.com' }, /cannot name an instance/);
  await refused(context(), { ownerEmail: 'not-an-address' }, /must be an e-mail address/);
  await refused(context(), { ownerEmail: 'a@b.c' }, /must be an e-mail address/);
  await refused(context(), { ownerEmail: 'a@example.com', storage: 's3' }, /needs --storage-endpoint/);
  const s3 = { ownerEmail: 'a@example.com', storage: 's3', storageEndpoint: 'https://s3.example.com' };
  await refused(context(), s3, /FOLIWAKE_STORAGE_ACCESS_KEY_ID.*never from a flag/);
  await refused(context(), { ownerEmail: 'a@example.com', traces: 'external' }, /needs --otlp-endpoint/);
  await refused(context(), { ownerEmail: 'a@example.com', publicOrigin: 'http://localhost:8080/path' }, /not an http\(s\) origin/);
  const taken = new FakeDocker();
  taken.addContainer({ project: 'foliwake', ports: [{ port: 8080 }] });
  await refused(context({ docker: taken }), { ownerEmail: 'a@example.com' }, /Instance foliwake exists already/);
  const second = { name: 'second', ownerEmail: 'a@example.com', port: '8080' };
  await refused(context({ docker: taken }), second, /Port 8080 is used by instance foliwake\. 8081 is free: --port 8081/);
  await refused(context({ busy: [9000] }), { ownerEmail: 'a@example.com', port: '9000' }, /9000 is used by another program/);
  const foreign = new FakeDocker();
  foreign.addContainer({ project: 'blog', ours: false });
  await refused(context({ docker: foreign }), { name: 'blog', ownerEmail: 'a@example.com' }, /not a Foliwake instance \(container blog-foliwake-1/);
  const foreignVolume = new FakeDocker();
  foreignVolume.addVolume('shop_data', {});
  await refused(context({ docker: foreignVolume }), { name: 'shop', ownerEmail: 'a@example.com' }, /volume shop_data/);
});

test('a second instance takes the next free port; a kept data volume is reused without the owner e-mail', async () => {
  const docker = new FakeDocker();
  docker.addContainer({ project: 'foliwake', ports: [{ port: 8080 }] });
  docker.addVolume('old_data', { 'dev.foliwake.instance': 'old', 'dev.foliwake.role': 'data' });
  const made = context({ docker });
  assert.equal(await runInstall(made.ctx, { name: 'old' }), 0);
  const env = parseEnv(read(made, 'old', '.env')).values;
  assert.equal(env.FOLIWAKE_HOST_PORT, '8081');
  assert.equal(env.FOLIWAKE_PUBLIC_ORIGIN, 'http://localhost:8081');
  assert.equal(env.FOLIWAKE_OWNER_EMAIL, '');
  assert.match(made.err.join('\n'), /data volume old_data of an earlier instance old exists/);
});

test('install in a terminal: the questions, a taken port offers the next, Jaeger on 127.0.0.1, the browser on yes', async () => {
  const docker = new FakeDocker();
  docker.addContainer({ project: 'foliwake', ports: [{ port: 8080 }] });
  const answers = ['staging', '127.0.0.1', '8080', true, '', 'you@example.com', 'volume', 'jaeger', 'badger', true, true];
  const made = context({ docker, interactive: true, answers });
  assert.equal(await runInstall(made.ctx, {}), 0);
  assert.deepEqual(answers, [], 'every answer used');
  assert.ok(!made.asked.some((message) => /^Image/.test(message)), 'the image is never asked');
  const ready = made.asked.find((message) => message.startsWith('Ready: '));
  assert.match(ready, / · ghcr\.io\/foliwake\/foliwake:main\. Install\?$/, 'the summary names the image');
  assert.match(made.asked.join('\n'), /Port 8080 is used by instance foliwake; use 8081\?/);
  const env = parseEnv(read(made, 'staging', '.env')).values;
  assert.equal(env.FOLIWAKE_HOST_PORT, '8081');
  assert.equal(env.JAEGER_CONFIG, 'badger');
  assert.equal(env.JAEGER_UI_PORT, '16686');
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://jaeger:4318');
  assert.equal(env.FOLIWAKE_ENVIRONMENT, 'staging');
  const compose = read(made, 'staging', 'compose.yaml');
  assert.match(compose, /'127\.0\.0\.1:\$\{JAEGER_UI_PORT:-16686\}:16686'/);
  assert.match(compose, /dev\.foliwake\.role: jaeger/);
  assert.ok(made.out.includes(`(browser) ${LINK}`));
  assert.ok(made.out.some((line) => line.startsWith('Traces: Jaeger at http://127.0.0.1:16686/')));
});

test('a failed pull removes the files again and hints `docker login ghcr.io` for a private image, never asking for a token', async () => {
  const docker = new FakeDocker({ images: {} });
  docker.pullFails = 'Error response from daemon: denied: denied';
  const made = context({ docker });
  await assert.rejects(runInstall(made.ctx, { ownerEmail: 'a@example.com' }), (error) => {
    assert.ok(error instanceof DockerFailure);
    assert.match(error.message, /docker login ghcr\.io -u <GitHub user>/);
    return true;
  });
  assert.throws(() => statSync(files(made, 'foliwake')), /ENOENT/);
});

test('pull policy: a failed pull fails even with the image on the engine; only `install --pull missing` uses a local image', async () => {
  const strict = new FakeDocker({ images: { 'foliwake:dev': 'sha256:local' } });
  strict.pullFails = 'pull access denied';
  const refused = context({ docker: strict });
  await assert.rejects(runInstall(refused.ctx, { ownerEmail: 'a@example.com', image: 'foliwake:dev' }), (error) => {
    assert.ok(error instanceof DockerFailure);
    assert.match(error.message, /--pull missing/);
    return true;
  });
  const local = new FakeDocker({ images: { 'foliwake:dev': 'sha256:local' } });
  local.pullFails = 'pull access denied';
  const fine = context({ docker: local });
  assert.equal(await runInstall(fine.ctx, { ownerEmail: 'a@example.com', image: 'foliwake:dev' }, { pull: 'missing' }), 0);
  assert.match(fine.err.join('\n'), /Using foliwake:dev as it is on this engine \(--pull missing\)/);
  assert.ok(!fine.docker.calls.some((call) => call.args.includes('pull')), 'nothing pulled');
});

test('update with a failed pull fails with the registry hint; it never says "up to date"', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  made.docker.pullFails = 'Error response from daemon: unauthorized: authentication required';
  const [instance] = await discoverInstances(made.ctx);
  const ups = () => made.docker.calls.filter((call) => call.args.includes('up')).length;
  const upsBefore = ups();
  await assert.rejects(runUpdate(made.ctx, instance, undefined), (error) => {
    assert.ok(error instanceof DockerFailure);
    assert.match(error.message, /docker login ghcr\.io -u <GitHub user>/);
    return true;
  });
  assert.ok(!made.out.some((line) => /up to date/.test(line)));
  await assert.rejects(runUpdate(made.ctx, instance, 'ghcr.io/foliwake/foliwake:sha-1234567'), DockerFailure);
  assert.equal(parseEnv(read(made, 'foliwake', '.env')).values.FOLIWAKE_IMAGE, 'ghcr.io/foliwake/foliwake:main', 'a failed pull does not pin --image');
  assert.equal(ups(), upsBefore, 'nothing recreated');
});

test('rollback to a local build: the printed command (--image <id> --pull missing) works without a registry', async () => {
  const docker = new FakeDocker({ images: { 'foliwake:dev': 'sha256:local', 'ghcr.io/foliwake/foliwake:main': 'sha256:aaaa1111' } });
  const made = context({ docker });
  assert.equal(await runInstall(made.ctx, { ownerEmail: 'a@example.com', image: 'foliwake:dev' }, { pull: 'missing' }), 0);
  let [instance] = await discoverInstances(made.ctx);
  assert.equal(await runUpdate(made.ctx, instance, 'ghcr.io/foliwake/foliwake:main'), 0);
  const rollback = made.out.at(-1);
  assert.equal(rollback, 'Roll back: foliwake docker update foliwake --image sha256:local --pull missing');
  docker.pullFails = 'pull access denied for sha256';
  [instance] = await discoverInstances(made.ctx);
  const [, image, pull] = /--image (\S+) --pull (\S+)$/.exec(rollback);
  assert.equal(await runUpdate(made.ctx, instance, image, pull), 0);
  [instance] = await discoverInstances(made.ctx);
  assert.equal(instance.containers[0].imageId, 'sha256:local');
});

test('a failed update pull puts both files back exactly as they were', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  const dir = files(made, 'foliwake');
  const composeText = `# my own note\n${read(made, 'foliwake', 'compose.yaml')}`;
  writeFileSync(path.join(dir, 'compose.yaml'), composeText);
  const envText = read(made, 'foliwake', '.env');
  made.docker.pullFails = 'unauthorized';
  const [instance] = await discoverInstances(made.ctx);
  await assert.rejects(runUpdate(made.ctx, instance, 'ghcr.io/foliwake/foliwake:sha-7654321'), DockerFailure);
  assert.equal(read(made, 'foliwake', 'compose.yaml'), composeText);
  assert.equal(read(made, 'foliwake', '.env'), envText);
  assert.equal(statSync(path.join(dir, '.env')).mode & 0o777, 0o600);
});

test('the server port is reserved before the Jaeger UI port is chosen', async () => {
  const made = context();
  assert.equal(await runInstall(made.ctx, { ownerEmail: 'a@example.com', port: '16686', traces: 'jaeger' }), 0);
  const env = parseEnv(read(made, 'foliwake', '.env')).values;
  assert.equal(env.FOLIWAKE_HOST_PORT, '16686');
  assert.equal(env.JAEGER_UI_PORT, '16687');
  const samePort = { ownerEmail: 'a@example.com', port: '16690', traces: 'jaeger', jaegerPort: '16690' };
  await assert.rejects(runInstall(context().ctx, samePort), /Jaeger UI port 16690 is used by instance foliwake \(its server\)/);
});

test('every name Compose would use is checked: a foreign jaeger-data volume, network or container refuses install and adding Jaeger', async () => {
  const foreignVolume = new FakeDocker();
  foreignVolume.addVolume('lab_jaeger-data', {});
  const foreignNetwork = new FakeDocker();
  foreignNetwork.addNetwork('lab_default', {});
  const foreignContainer = new FakeDocker();
  foreignContainer.addContainer({ project: 'other', service: 'x', ours: false });
  foreignContainer.containers.at(-1).Name = '/lab-jaeger-1';
  const cases = [
    [foreignVolume, /volume lab_jaeger-data/],
    [foreignNetwork, /network lab_default/],
    [foreignContainer, /container lab-jaeger-1/],
  ];
  for (const [docker, pattern] of cases) {
    const made = context({ docker });
    await assert.rejects(runInstall(made.ctx, { name: 'lab', ownerEmail: 'a@example.com', traces: 'jaeger' }), pattern);
    assert.ok(!made.docker.calls.some((call) => call.args.includes('up')), 'nothing started');
  }
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  made.docker.addVolume('foliwake_jaeger-data', {});
  const [instance] = await discoverInstances(made.ctx);
  await assert.rejects(runConfigure(made.ctx, instance, { traces: 'jaeger', jaegerStore: 'badger' }), /Jaeger is not added: volume foliwake_jaeger-data/);
  assert.equal(parseEnv(read(made, 'foliwake', '.env')).values.FOLIWAKE_TRACES, 'none', 'nothing was changed');
});

test('configure keeps the Jaeger settings it is not given: the store when only the port changes, the port when only the store does', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com', traces: 'jaeger', jaegerStore: 'badger', jaegerPort: '16700' });
  let [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'jaeger', jaegerPort: '16701' }), 0);
  let env = parseEnv(read(made, 'foliwake', '.env')).values;
  assert.equal(env.JAEGER_CONFIG, 'badger');
  assert.equal(env.JAEGER_UI_PORT, '16701');
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'jaeger', jaegerStore: 'memory' }), 0);
  env = parseEnv(read(made, 'foliwake', '.env')).values;
  assert.equal(env.JAEGER_CONFIG, 'memory');
  assert.equal(env.JAEGER_UI_PORT, '16701');
});

test('Jaeger traces set FOLIWAKE_TRACE_URL_TEMPLATE to their UI port; configure moves it with the port, --traces none clears it', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com', traces: 'jaeger', jaegerPort: '16700' });
  const template = () => parseEnv(read(made, 'foliwake', '.env')).values.FOLIWAKE_TRACE_URL_TEMPLATE;
  const serverEnv = () => made.docker.containers.find((c) => c.Config.Labels['dev.foliwake.role'] === 'server').Config.Env;
  assert.equal(template(), 'http://127.0.0.1:16700/trace/{traceId}');
  assert.ok(serverEnv().includes('FOLIWAKE_TRACE_URL_TEMPLATE=http://127.0.0.1:16700/trace/{traceId}'), 'the server gets it');
  let [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'jaeger', jaegerPort: '16701' }), 0);
  assert.equal(template(), 'http://127.0.0.1:16701/trace/{traceId}');
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'none' }), 0);
  assert.equal(template(), undefined);
  assert.ok(!serverEnv().some((line) => line.startsWith('FOLIWAKE_TRACE_URL_TEMPLATE=http')), 'no link without traces');
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'jaeger' }), 0);
  assert.match(template(), /^http:\/\/127\.0\.0\.1:\d+\/trace\/\{traceId\}$/);
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'external', otlpEndpoint: 'https://otlp.example.com' }), 0);
  assert.equal(template(), undefined, 'the link to the instance\'s Jaeger goes with it');
});

test('the operator\'s own .env lines reach the server container (env_file); the generated values still win', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  assert.match(read(made, 'foliwake', 'compose.yaml'), /env_file: \[ \.env \]|env_file:\n\s+- \.env/);
  const envPath = path.join(files(made, 'foliwake'), '.env');
  writeFileSync(envPath, `${readFileSync(envPath, 'utf8')}FOLIWAKE_TRACE_ORIGIN_RATIO=0.1\nMYSITE__PREVIEW_TOKEN=${'t'.repeat(32)}\n`);
  const [instance] = await discoverInstances(made.ctx);
  assert.equal(await runUpdate(made.ctx, instance, undefined), 0);
  const server = made.docker.containers.find((c) => c.Config.Labels['dev.foliwake.role'] === 'server');
  assert.ok(server.Config.Env.includes('FOLIWAKE_TRACE_ORIGIN_RATIO=0.1'));
  assert.ok(server.Config.Env.includes(`MYSITE__PREVIEW_TOKEN=${'t'.repeat(32)}`));
  assert.ok(server.Config.Env.includes('FOLIWAKE_PUBLIC_ORIGIN=http://localhost:8080'));
});

test('remove in a terminal with --yes: choosing Delete still takes the typed name', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  const [instance] = await discoverInstances(made.ctx);
  made.ctx.interactive = true;
  const asked = [];
  made.ctx.asker.select = async () => 'delete';
  made.ctx.asker.text = async (message) => {
    asked.push(message);
    return 'not-the-name';
  };
  assert.equal(await runRemove(made.ctx, instance, { yes: true }), 0);
  assert.deepEqual(asked, ['Type foliwake to delete its data for good']);
  assert.match(made.err.join('\n'), /did not match; the data is kept/);
  assert.ok(made.docker.volumes.some((v) => v.Name === 'foliwake_data'));
});

test('start, stop, restart by project name; a taken port is explained; link uses the owner e-mail of the container', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'owner@example.com' });
  const [instance] = await discoverInstances(made.ctx);
  assert.equal(await runLifecycle(made.ctx, instance, 'stop'), 0);
  assert.equal((await discoverInstances(made.ctx))[0].containers[0].state, 'exited');
  assert.equal(summarize((await discoverInstances(made.ctx))[0]).status, 'stopped');
  await runLifecycle(made.ctx, instance, 'start');
  assert.ok(made.docker.calls.some((call) => call.args.join(' ') === 'compose -p foliwake start'));
  const running = (await discoverInstances(made.ctx))[0];
  assert.equal(await runLink(made.ctx, running, undefined), 0);
  assert.ok(made.docker.calls.some((call) => call.args.join(' ').endsWith('foliwake account link --email owner@example.com')));
  made.docker.upFails = 'x';
  const allocated = 'Error response from daemon: Bind for 127.0.0.1:8080 failed: port is already allocated';
  assert.match(translatePortError(allocated, 'foliwake'), /Port 8080 is taken .*foliwake docker configure foliwake --port/);
});

test('update: the same image is "already up to date"; a new one is recreated and the rollback image recorded', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  let [instance] = await discoverInstances(made.ctx);
  assert.equal(await runUpdate(made.ctx, instance, undefined), 0);
  assert.match(made.out.at(-1), /already up to date/);
  made.docker.pullTo = 'sha256:bbbb2222';
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runUpdate(made.ctx, instance, undefined), 0);
  assert.match(made.out.join('\n'), /Updated foliwake: .*@aaaa1111 → .*@bbbb2222/);
  assert.match(made.out.at(-1), /^Roll back: foliwake docker update foliwake --image ghcr\.io\/foliwake\/foliwake@sha256:digest-aaaa$/);
  assert.equal(parseEnv(read(made, 'foliwake', '.env')).values.FOLIWAKE_PREVIOUS_IMAGE, 'ghcr.io/foliwake/foliwake@sha256:digest-aaaa');
});

test('configure: changes only the given keys, keeps the operator\'s own .env lines, adds or drops Jaeger', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  const envPath = path.join(files(made, 'foliwake'), '.env');
  writeFileSync(envPath, `${readFileSync(envPath, 'utf8')}FOLIWAKE_TRACE_ORIGIN_RATIO=0.1\n# my note\n`);
  let [instance] = await discoverInstances(made.ctx);
  await assert.rejects(runConfigure(made.ctx, instance, {}), /Nothing to change/);
  await assert.rejects(runConfigure(made.ctx, instance, { jaegerStore: 'badger' }), /go with --traces/);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'jaeger', port: '8090' }), 0);
  const text = readFileSync(envPath, 'utf8');
  assert.match(text, /^FOLIWAKE_TRACE_ORIGIN_RATIO=0\.1$/m);
  assert.match(text, /^# my note$/m);
  const env = parseEnv(text).values;
  assert.equal(env.FOLIWAKE_HOST_PORT, '8090');
  assert.equal(env.FOLIWAKE_PUBLIC_ORIGIN, 'http://localhost:8090', 'the default address follows the port');
  assert.equal(env.JAEGER_CONFIG, 'memory');
  assert.match(read(made, 'foliwake', 'compose.yaml'), /jaeger:/);
  assert.ok(made.docker.calls.some((call) => call.args.includes('--remove-orphans')));
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'none' }), 0);
  assert.equal(parseEnv(readFileSync(envPath, 'utf8')).values.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  assert.doesNotMatch(read(made, 'foliwake', 'compose.yaml'), /^ {2}jaeger:|^x-jaeger/m);
});

test('update and configure need the files on this computer; the lifecycle commands do not', async () => {
  const docker = new FakeDocker();
  docker.addContainer({ project: 'elsewhere' });
  const made = context({ docker });
  const [instance] = await discoverInstances(made.ctx);
  await assert.rejects(runUpdate(made.ctx, instance, undefined), /settings of elsewhere are not on this computer/);
  await assert.rejects(runConfigure(made.ctx, instance, { port: '8099' }), /not on this computer/);
  assert.equal(await runLifecycle(made.ctx, instance, 'restart'), 0);
  assert.match(statusLines(await instanceStatus(made.ctx, instance)).join('\n'), /files missing on this computer/);
});

test('remove: refused without a terminal unless --yes; keeps the data volume by default; --delete-data deletes it', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  let [instance] = await discoverInstances(made.ctx);
  await assert.rejects(runRemove(made.ctx, instance, {}), /needs --yes/);
  await assert.rejects(runRemove(made.ctx, instance, { deleteData: true }), /needs --yes/);
  assert.equal(await runRemove(made.ctx, instance, { yes: true }), 0);
  assert.match(made.out.at(-1), /Data kept in foliwake_data/);
  assert.throws(() => statSync(files(made, 'foliwake')), /ENOENT/);
  [instance] = await discoverInstances(made.ctx);
  assert.equal(summarize(instance).status, 'data only');
  assert.equal(await runRemove(made.ctx, instance, { deleteData: true, yes: true }), 0);
  assert.deepEqual(await discoverInstances(made.ctx), []);
});

test('remove in a terminal: deleting the data needs the name typed; a wrong name keeps it', async () => {
  const made = context({ interactive: true, answers: ['foliwake', '127.0.0.1', '', '', 'a@example.com', 'volume', 'none', true, false] });
  await runInstall(made.ctx, {});
  let [instance] = await discoverInstances(made.ctx);
  made.ctx.asker.confirm = async () => true;
  made.ctx.asker.select = async () => 'delete';
  made.ctx.asker.text = async () => 'wrong';
  assert.equal(await runRemove(made.ctx, instance, {}), 0);
  assert.match(made.err.join('\n'), /did not match; the data is kept/);
  [instance] = await discoverInstances(made.ctx);
  assert.equal(instance.volumes.length, 1);
});
