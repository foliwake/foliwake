// The compose template of `foliwake docker` (config/docker/compose.yaml of @foliwake/cli, the engine's
// CLI plugin) has not drifted from deploy/docker/compose.yaml and deploy/docker/jaeger/*.yaml: same
// image, ports, hardening and environment; the same Jaeger configurations, inline. The file the CLI
// generates from it is tested in @foliwake/cli (foliwake/foliwake-js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI_PACKAGE = path.dirname(createRequire(import.meta.url).resolve('@foliwake/cli/package.json'));
const TEMPLATE = path.join(CLI_PACKAGE, 'config/docker/compose.yaml');
/** The image the engine publishes (.github/workflows/docker-image.yml) and both files default to. */
const DEFAULT_IMAGE = 'ghcr.io/foliwake/foliwake:main';
const read = (p) => readFile(path.resolve(ROOT, p), 'utf8');
const parse = async (p) => YAML.parse(await read(p), { merge: true });

test('server service: the same image default, port, volume and hardening as deploy/docker/compose.yaml; every variable it passes', async () => {
  const deploy = (await parse('deploy/docker/compose.yaml')).services.foliwake;
  const template = (await parse(TEMPLATE)).services.foliwake;
  assert.equal(template.image, deploy.image);
  assert.equal(deploy.image, `\${FOLIWAKE_IMAGE:-${DEFAULT_IMAGE}}`);
  for (const key of ['ports', 'volumes', 'read_only', 'tmpfs', 'security_opt', 'restart', 'logging']) assert.deepEqual(template[key], deploy[key], key);
  // The template passes its whole .env to the server; the file here names each variable.
  assert.deepEqual(template.env_file, ['.env']);
  const { FOLIWAKE_NO_UPDATE_CHECK: noCheck, ...named } = deploy.environment;
  assert.equal(noCheck, '${FOLIWAKE_NO_UPDATE_CHECK:-}');
  // A value of the template's own would win over the one in .env.
  assert.ok([undefined, noCheck].includes(template.environment.FOLIWAKE_NO_UPDATE_CHECK));
  for (const [key, value] of Object.entries(named)) assert.equal(template.environment[key], value, key);
  assert.equal(template.build, undefined, 'the CLI pulls; it does not build from a checkout');
  assert.equal(template.profiles, undefined);
});

test('jaeger service: same pinned image, environment, loopback UI, unpublished OTLP, hardening; configurations equal to deploy/docker/jaeger/', async () => {
  const deploy = (await parse('deploy/docker/compose.yaml')).services.jaeger;
  const templateDoc = await parse(TEMPLATE);
  const template = templateDoc.services.jaeger;
  for (const key of ['image', 'ports', 'expose', 'read_only', 'security_opt', 'restart', 'logging']) assert.deepEqual(template[key], deploy[key], key);
  assert.deepEqual(template.volumes, ['jaeger-data:/tmp']);
  for (const [key, value] of Object.entries(deploy.environment)) assert.equal(template.environment[key], value, key);
  assert.deepEqual(template.command, ['--config=env:JAEGER_YAML_${JAEGER_CONFIG:-memory}']);
  const byConfig = /^--config=file:\/etc\/jaeger\/\$\{JAEGER_CONFIG:-memory\}\.yaml$/;
  assert.match(deploy.command[0], byConfig, 'both choose memory.yaml or badger.yaml by JAEGER_CONFIG');
  for (const store of ['memory', 'badger']) {
    const inline = template.environment[`JAEGER_YAML_${store}`].replaceAll('$$', '$');
    assert.deepEqual(YAML.parse(inline), YAML.parse(await read(`deploy/docker/jaeger/${store}.yaml`)), `${store}.yaml`);
  }
  assert.deepEqual(Object.keys(templateDoc.volumes), Object.keys((await parse('deploy/docker/compose.yaml')).volumes));
});
