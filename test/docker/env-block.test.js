// The .env of an instance (src/docker/env-block.ts, env-verify.ts): the operator's text kept byte
// for byte and never parsed to rewrite it, then the CLI's block LAST (Compose takes the last
// definition), written in one form; markers only as standalone lines; after each write Compose
// itself is asked what it reads, and any difference puts the previous files back.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { DockerUsageError } from '../../dist/docker/context.js';
import { BLOCK_BEGIN, BLOCK_END, envLine, parseEnv, renderEnv } from '../../dist/docker/env-block.js';
import { differingKeys } from '../../dist/docker/env-verify.js';
import { discoverInstances } from '../../dist/docker/instance.js';
import { runInstall } from '../../dist/docker/install.js';
import { runConfigure, runUpdate } from '../../dist/docker/update.js';
import { REAL_COMPOSE, fakeContext } from './fake-docker.js';

const cleanups = [];
after(() => cleanups.forEach((fn) => fn()));
function context(options) {
  const made = fakeContext(options);
  cleanups.push(made.remove);
  return made;
}
const envPath = (made) => path.join(made.dir, 'docker', 'foliwake', '.env');
const needsCompose = REAL_COMPOSE ? false : 'needs `docker compose` (Compose itself reads the file)';

/** Operator lines that Compose reads in its own ways; the CLI never rewrites or reinterprets them. */
const ODD_BEFORE = [
  '# my notes',
  "MY_GREETING='Let\\'s go!'",
  "MY_PATH='value\\\\'",
  'MY_JSON="{\\"hello\\": \\"json\\"}"',
  "MY_MULTI='two",
  "lines'",
  '',
].join('\n');
const ODD_AFTER = [
  'MY_TABS=some\\tvalue # comment',
  'export MY_EXPORTED=1',
  'MY_COLON: value',
  'OTHER="text" MY_SAME_LINE=second',
  'MYSITE__PREVIEW_TOKEN=tttttttttttttttttttttttttttttttt',
  '',
].join('\n');

test('the block holds one form only: bare, or single-quoted without apostrophe, backslash or line break', () => {
  assert.equal(envLine('FOLIWAKE_DOMAIN', 'example.com'), 'FOLIWAKE_DOMAIN=example.com');
  const template = 'http://127.0.0.1:16686/trace/{traceId}';
  assert.equal(envLine('FOLIWAKE_TRACE_URL_TEMPLATE', template), `FOLIWAKE_TRACE_URL_TEMPLATE='${template}'`);
  assert.equal(envLine('OTEL_EXPORTER_OTLP_HEADERS', 'a=b c$d'), "OTEL_EXPORTER_OTLP_HEADERS='a=b c$d'");
  for (const value of ["it's", 'back\\slash', 'value\\', 'two\nlines']) {
    assert.throws(
      () => envLine('OTEL_EXPORTER_OTLP_HEADERS', value),
      DockerUsageError,
      JSON.stringify(value),
    );
  }
});

test('round trip: the operator\'s odd lines before and after the block come back byte for byte, in order, with the block moved last', () => {
  const block = renderEnv({ values: { FOLIWAKE_IMAGE: 'img', FOLIWAKE_TRACE_URL_TEMPLATE: 'http://x/{traceId}' } });
  const text = `${ODD_BEFORE}\n${block}${ODD_AFTER}`;
  const parsed = parseEnv(text);
  assert.deepEqual(parsed.values, { FOLIWAKE_IMAGE: 'img', FOLIWAKE_TRACE_URL_TEMPLATE: 'http://x/{traceId}' });
  assert.equal(parsed.operator, `${ODD_BEFORE}\n${ODD_AFTER}`);
  const rendered = renderEnv(parsed);
  assert.equal(rendered, `${ODD_BEFORE}\n${ODD_AFTER}${block}`);
  assert.ok(rendered.endsWith(`${BLOCK_END}\n`), 'the block is last');
  assert.equal(renderEnv(parseEnv(rendered)), rendered, 'a second round trip changes nothing');
});

test('markers are standalone lines only: inline, repeated, unclosed or out of order is refused, and no text is dropped', () => {
  const block = renderEnv({ values: { FOLIWAKE_DOMAIN: 'example.com' } });
  const inline = `${BLOCK_BEGIN}\nFOLIWAKE_DOMAIN=example.com\nMY_NOTE=precious # ${BLOCK_END}\n${BLOCK_END}\n`;
  assert.throws(() => parseEnv(inline), /line 3 names a marker but is not one/);
  assert.throws(() => parseEnv(`${block}${block}`), /a marker is missing or repeated/);
  assert.throws(() => parseEnv(`MY=1\n${BLOCK_BEGIN}\nFOLIWAKE_DOMAIN=x\n`), /a marker is missing or repeated/);
  assert.throws(() => parseEnv(`${BLOCK_END}\nFOLIWAKE_DOMAIN=x\n${BLOCK_BEGIN}\n`), /end marker comes before the start marker/);
  const trailingSpaces = `${BLOCK_BEGIN}   \nFOLIWAKE_DOMAIN=example.com\n${BLOCK_END}\t\n`;
  assert.deepEqual(parseEnv(trailingSpaces).values, { FOLIWAKE_DOMAIN: 'example.com' });
});

test('a block edited by hand, and a line of the operator\'s that starts by assigning a key of the CLI\'s, are refused with the line', () => {
  const edited = `${BLOCK_BEGIN}\nFOLIWAKE_DOMAIN="example.com"\n${BLOCK_END}\n`;
  assert.throws(() => parseEnv(edited), /line 2: the block managed by foliwake docker was edited by hand/);
  assert.throws(() => parseEnv(`${BLOCK_BEGIN}\nMY_VAR=1\n${BLOCK_END}\n`), /edited by hand/);
  const block = renderEnv({ values: { FOLIWAKE_DOMAIN: 'example.com' } });
  for (const form of ['FOLIWAKE_IMAGE=x', 'export FOLIWAKE_IMAGE=x', 'FOLIWAKE_IMAGE: x', '  FOLIWAKE_IMAGE = x']) {
    assert.throws(
      () => parseEnv(`MY=1\n${form}\n${block}`, 'x/.env'),
      /^Error: x\/\.env, line 2: FOLIWAKE_IMAGE is set outside the block/,
      form,
    );
  }
});

test('a file of an earlier build (header line, keys, then the operator\'s lines) becomes the same lines and the block after them', () => {
  const old = [
    '# Written by `foliwake docker` (configure rewrites its own keys; other lines are kept). Private: mode 0600.',
    'FOLIWAKE_IMAGE=img',
    "FOLIWAKE_TRACE_URL_TEMPLATE='http://x/{traceId}'",
    "MY_VAR='Let\\'s go!'",
    '',
  ].join('\n');
  const parsed = parseEnv(old);
  assert.deepEqual(parsed.values, { FOLIWAKE_IMAGE: 'img', FOLIWAKE_TRACE_URL_TEMPLATE: 'http://x/{traceId}' });
  const expected = `MY_VAR='Let\\'s go!'\n${BLOCK_BEGIN}\nFOLIWAKE_IMAGE=img\nFOLIWAKE_TRACE_URL_TEMPLATE='http://x/{traceId}'\n${BLOCK_END}\n`;
  assert.equal(renderEnv(parsed), expected);
});

test('configure keeps the operator\'s odd lines byte for byte and puts the block last; Compose reads the block\'s values', { skip: needsCompose }, async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com', traces: 'jaeger', jaegerPort: '16700' });
  const installed = readFileSync(envPath(made), 'utf8');
  // The block first, then the operator's text: as an operator might have arranged it.
  writeFileSync(envPath(made), `${ODD_BEFORE}\n${installed}${ODD_AFTER}`);
  let [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { domain: 'example.test' }), 0);
  const text = readFileSync(envPath(made), 'utf8');
  assert.ok(text.startsWith(`${ODD_BEFORE}\n${ODD_AFTER}${BLOCK_BEGIN}\n`), 'the operator\'s lines, unchanged and in order, then the block');
  assert.match(text, /^FOLIWAKE_DOMAIN=example\.test$/m);
  const values = parseEnv(text).values;
  assert.deepEqual(await differingKeys(made.ctx, 'foliwake', values), []);
  [instance] = await discoverInstances(made.ctx);
  assert.equal(instance.containers.length > 0, true);
});

test('a same-line override above the block cannot win: the block is last, and Compose reads the CLI\'s value', { skip: needsCompose }, async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  writeFileSync(envPath(made), `OTHER="text" FOLIWAKE_DOMAIN=override.example\n${readFileSync(envPath(made), 'utf8')}`);
  const [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { domain: 'mine.example' }), 0);
  const values = parseEnv(readFileSync(envPath(made), 'utf8')).values;
  assert.equal(values.FOLIWAKE_DOMAIN, 'mine.example');
  assert.deepEqual(await differingKeys(made.ctx, 'foliwake', values), [], 'Compose reads mine.example');
});

test('a quote left open is caught by Compose\'s own reading: refused, files put back byte for byte, no value printed', { skip: needsCompose }, async () => {
  const secret = 'S3cr3tHeaderValue';
  const made = context({ env: { OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${secret}` } });
  await runInstall(made.ctx, { ownerEmail: 'a@example.com', traces: 'external', otlpEndpoint: 'https://otlp.example.com' });
  const opened = `MY_OPEN='never closed\n${readFileSync(envPath(made), 'utf8')}`;
  writeFileSync(envPath(made), opened);
  const compose = readFileSync(path.join(made.dir, 'docker', 'foliwake', 'compose.yaml'), 'utf8');
  const [instance] = await discoverInstances(made.ctx);
  const failure = await runConfigure(made.ctx, instance, { domain: 'x.example' }).then(() => null, (error) => error);
  assert.ok(failure instanceof DockerUsageError, String(failure));
  assert.ok(!failure.message.includes(secret), 'no value in the message');
  assert.ok(!made.text().includes(secret), 'no value printed');
  assert.equal(readFileSync(envPath(made), 'utf8'), opened, '.env put back byte for byte');
  assert.equal(readFileSync(path.join(made.dir, 'docker', 'foliwake', 'compose.yaml'), 'utf8'), compose);
});

test('a key Compose reads differently from the block refuses the write and names the key, never its value', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  const before = readFileSync(envPath(made), 'utf8');
  made.docker.configOverrides = { FOLIWAKE_PUBLIC_ORIGIN: 'http://overridden.example' };
  const [instance] = await discoverInstances(made.ctx);
  const failure = await runConfigure(made.ctx, instance, { domain: 'x.example' }).then(() => null, (error) => error);
  assert.ok(failure instanceof DockerUsageError, String(failure));
  assert.match(failure.message, /Compose does not read FOLIWAKE_PUBLIC_ORIGIN as foliwake docker wrote it/);
  assert.ok(!failure.message.includes('overridden.example') && !failure.message.includes('localhost:8080'));
  assert.equal(readFileSync(envPath(made), 'utf8'), before, 'the previous .env is back');
  made.docker.configOverrides = null;
  made.docker.configFails = 'line 3: unterminated quoted value \'secret';
  const unreadable = await runConfigure(made.ctx, instance, { domain: 'x.example' }).then(() => null, (error) => error);
  assert.match(unreadable.message, /Compose cannot read the settings of foliwake/);
  assert.ok(!unreadable.message.includes('secret'), 'Compose\'s message is not repeated');
  assert.equal(readFileSync(envPath(made), 'utf8'), before);
});

test('--trace-url-template: with external traces; "" removes it; refused with --traces none or jaeger, and when not usable', async () => {
  const made = context();
  const request = {
    ownerEmail: 'a@example.com',
    traces: 'external',
    otlpEndpoint: 'https://otlp.example.com',
    traceUrlTemplate: 'https://traces.example.com/trace/{traceId}',
  };
  assert.equal(await runInstall(made.ctx, request), 0);
  const template = () => parseEnv(readFileSync(envPath(made), 'utf8')).values.FOLIWAKE_TRACE_URL_TEMPLATE;
  assert.equal(template(), 'https://traces.example.com/trace/{traceId}');
  let [instance] = await discoverInstances(made.ctx);
  await assert.rejects(runConfigure(made.ctx, instance, { traceUrlTemplate: 'https://traces.example.com/no-placeholder' }), /--trace-url-template: /);
  for (const traces of ['none', 'jaeger']) {
    await assert.rejects(
      runConfigure(made.ctx, instance, { traces, traceUrlTemplate: 'https://t.example/{traceId}' }),
      /--trace-url-template goes with --traces external/,
      traces,
    );
  }
  assert.equal(template(), 'https://traces.example.com/trace/{traceId}', 'nothing changed');
  assert.equal(await runConfigure(made.ctx, instance, { traceUrlTemplate: '' }), 0);
  assert.equal(template(), undefined);
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { traces: 'jaeger' }), 0);
  [instance] = await discoverInstances(made.ctx);
  await assert.rejects(runConfigure(made.ctx, instance, { traceUrlTemplate: 'https://t.example/{traceId}' }), /with Jaeger the CLI sets it/);
  const jaegerInstall = { ownerEmail: 'a@example.com', traces: 'jaeger', traceUrlTemplate: 'https://t.example/{traceId}' };
  await assert.rejects(runInstall(context().ctx, jaegerInstall), /goes with --traces external/);
});

test('settings with a file missing are refused before any write, and never deleted', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  const dir = path.join(made.dir, 'docker', 'foliwake');
  const envText = readFileSync(envPath(made), 'utf8');
  rmSync(path.join(dir, 'compose.yaml'));
  made.docker.configOverrides = { FOLIWAKE_DOMAIN: 'would-fail.example' };
  const [instance] = await discoverInstances(made.ctx);
  const runs = [
    () => runConfigure(made.ctx, instance, { domain: 'x.example' }),
    () => runUpdate(made.ctx, instance, undefined),
  ];
  for (const run of runs) {
    const failure = await run().then(() => null, (error) => error);
    assert.ok(failure instanceof DockerUsageError, String(failure));
    assert.match(failure.message, /settings of foliwake are incomplete: .*compose\.yaml cannot be read \(ENOENT\)/);
    assert.equal(readFileSync(envPath(made), 'utf8'), envText, '.env, secrets and all, is still there unchanged');
    assert.ok(!existsSync(path.join(dir, 'compose.yaml')), 'nothing was written in its place');
  }
});

test('an undo removes only a folder this write created; files that were there come back as they were', async () => {
  const fresh = context();
  fresh.docker.configOverrides = { FOLIWAKE_DOMAIN: 'other.example' };
  await assert.rejects(runInstall(fresh.ctx, { ownerEmail: 'a@example.com' }), /Compose does not read FOLIWAKE_DOMAIN/);
  assert.ok(!existsSync(path.join(fresh.dir, 'docker', 'foliwake')), 'the folder this install created is gone');

  const leftover = context();
  const dir = path.join(leftover.dir, 'docker', 'foliwake');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, '.env'), 'MY_OWN=1\n');
  writeFileSync(path.join(dir, 'compose.yaml'), '# an earlier attempt\n');
  leftover.docker.pullFails = 'Error response from daemon: denied';
  await assert.rejects(runInstall(leftover.ctx, { ownerEmail: 'a@example.com' }), /Could not pull/);
  assert.equal(readFileSync(path.join(dir, '.env'), 'utf8'), 'MY_OWN=1\n', 'the files that were there are back');
  assert.equal(readFileSync(path.join(dir, 'compose.yaml'), 'utf8'), '# an earlier attempt\n');
});

test('configure keeps FOLIWAKE_TRUST_PROXY in step with the public address, both ways, as install sets it', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  const trust = () => parseEnv(readFileSync(envPath(made), 'utf8')).values.FOLIWAKE_TRUST_PROXY;
  assert.equal(trust(), '');
  let [instance] = await discoverInstances(made.ctx);
  const publicAddress = { publicOrigin: 'https://foliwake.example.com', domain: 'example.com' };
  assert.equal(await runConfigure(made.ctx, instance, publicAddress), 0);
  assert.equal(trust(), '1', 'behind a proxy: X-Forwarded-For is believed');
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { publicOrigin: 'http://localhost:8080' }), 0);
  assert.equal(trust(), '', 'this computer only: it is not');
});

test('a port open to every network never trusts X-Forwarded-For: anyone reaching it could name any address', async () => {
  const exposed = context();
  const publicAddress = { publicOrigin: 'https://foliwake.example.com', domain: 'example.com' };
  await runInstall(exposed.ctx, { ownerEmail: 'a@example.com', bind: '0.0.0.0', ...publicAddress });
  const trust = (made) => parseEnv(readFileSync(envPath(made), 'utf8')).values.FOLIWAKE_TRUST_PROXY;
  assert.equal(trust(exposed), '', 'bound to 0.0.0.0: not trusted');
  assert.match(exposed.text(), /FOLIWAKE_TRUST_PROXY is not set/);

  const local = context();
  await runInstall(local.ctx, { ownerEmail: 'a@example.com', bind: '127.0.0.1', ...publicAddress });
  assert.equal(trust(local), '1', 'only the proxy on this computer reaches 127.0.0.1');
  assert.doesNotMatch(local.text(), /FOLIWAKE_TRUST_PROXY is not set/);

  const [instance] = await discoverInstances(local.ctx);
  assert.equal(await runConfigure(local.ctx, instance, { bind: '0.0.0.0' }), 0);
  assert.equal(trust(local), '', 'configure opening the port stops the trust');
  assert.match(local.text(), /FOLIWAKE_TRUST_PROXY is not set/);
});
