// The compose template of `foliwake docker` (config/docker/compose.yaml, shipped in the package)
// has not drifted from deploy/docker/compose.yaml and deploy/docker/jaeger/*.yaml: same image,
// ports, hardening and environment; the same Jaeger configurations, inline. And the file the CLI
// generates from it: labels everywhere, Jaeger only when chosen, no secret value.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import YAML from 'yaml';

import { DEFAULT_IMAGE, TEMPLATE_FILE, composeFile } from '../../dist/docker/compose-file.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFile(path.join(ROOT, p), 'utf8');
const parse = async (p) => YAML.parse(await read(p), { merge: true });

test('the template ships in the package and is the file the CLI reads', async () => {
  assert.equal(TEMPLATE_FILE, path.join(ROOT, 'config/docker/compose.yaml'));
  const pkg = JSON.parse(await read('package.json'));
  assert.ok(pkg.files.includes('config/docker/'), 'package.json "files" ships config/docker/');
});

test('server service: the same image default, port, volume and hardening as deploy/docker/compose.yaml; every variable it passes', async () => {
  const deploy = (await parse('deploy/docker/compose.yaml')).services.foliwake;
  const template = (await parse('config/docker/compose.yaml')).services.foliwake;
  assert.equal(template.image, deploy.image);
  assert.equal(deploy.image, `\${FOLIWAKE_IMAGE:-${DEFAULT_IMAGE}}`);
  for (const key of ['ports', 'volumes', 'read_only', 'tmpfs', 'security_opt', 'restart', 'logging']) assert.deepEqual(template[key], deploy[key], key);
  for (const [key, value] of Object.entries(deploy.environment)) assert.equal(template.environment[key], value, key);
  assert.equal(template.build, undefined, 'the CLI pulls; it does not build from a checkout');
  assert.equal(template.profiles, undefined);
});

test('jaeger service: same pinned image, environment, loopback UI, unpublished OTLP, hardening; configurations equal to deploy/docker/jaeger/', async () => {
  const deploy = (await parse('deploy/docker/compose.yaml')).services.jaeger;
  const templateDoc = await parse('config/docker/compose.yaml');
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

test('generated: labels on the containers, volumes and network; Jaeger only with Jaeger traces; variables only', async () => {
  const none = YAML.parse(await composeFile({ name: 'blog', traces: 'none', cliVersion: '1.2.3' }), { merge: true });
  assert.equal(none.name, 'blog');
  assert.deepEqual(Object.keys(none.services), ['foliwake']);
  assert.deepEqual(none.services.foliwake.labels, {
    'dev.foliwake.instance': 'blog',
    'dev.foliwake.role': 'server',
    'dev.foliwake.traces': 'none',
    'dev.foliwake.cli': '1.2.3',
  });
  assert.deepEqual(none.volumes, { data: { labels: { 'dev.foliwake.instance': 'blog', 'dev.foliwake.role': 'data' } } });
  assert.deepEqual(none.networks.default.labels, { 'dev.foliwake.instance': 'blog' });
  assert.ok(!Object.keys(none).some((key) => key.startsWith('x-')));

  const text = await composeFile({ name: 'blog', traces: 'jaeger', cliVersion: '1.2.3' });
  const jaeger = YAML.parse(text, { merge: true });
  assert.deepEqual(Object.keys(jaeger.services), ['foliwake', 'jaeger']);
  assert.equal(jaeger.services.jaeger.labels['dev.foliwake.role'], 'jaeger');
  assert.equal(jaeger.services.foliwake.labels['dev.foliwake.traces'], 'jaeger');
  assert.deepEqual(jaeger.services.foliwake.depends_on, { jaeger: { condition: 'service_started' } });
  assert.equal(jaeger.volumes['jaeger-data'].labels['dev.foliwake.instance'], 'blog');
  assert.match(jaeger.services.jaeger.environment.JAEGER_YAML_badger, /spans: \$\$\{env:JAEGER_TTL:-168h\}/);
  for (const value of Object.values(jaeger.services.foliwake.environment)) {
    assert.match(String(value), /^\$\{[A-Z0-9_]+:-[^}]*\}$/, 'each value is a variable of .env');
  }
  assert.match(text, /^# Generated by `foliwake docker` 1\.2\.3 for instance blog/);
  assert.doesNotMatch(text, /The template of `foliwake docker`/, 'the template header is not copied');
});

test('generated with --cache varnish: the pinned Varnish, its port, the shared VCL volume; nothing without it', async () => {
  const text = await composeFile({ name: 'blog', traces: 'none', cliVersion: '1.2.3', cache: 'varnish' });
  const doc = YAML.parse(text, { merge: true });
  assert.deepEqual(Object.keys(doc.services), ['foliwake', 'varnish']);
  const varnish = doc.services.varnish;
  assert.match(varnish.image, /^varnish:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.equal(varnish.labels['dev.foliwake.role'], 'cache');
  assert.deepEqual(varnish.ports, ['${FOLIWAKE_BIND:-127.0.0.1}:${VARNISH_PORT:-8090}:80']);
  assert.deepEqual(varnish.volumes, ['vcl:/etc/varnish/foliwake:ro']);
  assert.equal(varnish.read_only, true);
  assert.match(varnish.command.at(-1), /varnishreload/);
  assert.deepEqual(doc.services.foliwake.volumes, ['data:/data', 'vcl:/varnish']);
  assert.deepEqual(doc.volumes.vcl.labels, { 'dev.foliwake.instance': 'blog', 'dev.foliwake.role': 'vcl' });
  const none = YAML.parse(await composeFile({ name: 'blog', traces: 'none', cliVersion: '1.2.3' }), { merge: true });
  assert.deepEqual(none.services.foliwake.volumes, ['data:/data']);
  assert.equal(none.volumes.vcl, undefined);
});
