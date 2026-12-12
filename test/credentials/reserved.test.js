// Reserved credential names (src/credentials/reserved.ts): a plugin is never given one of the engine's
// own secrets. Refused when a source configuration loads, and again when values are resolved for a
// plugin, so a configuration that skipped the first check still never reaches a backend.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { envName } from '@foliwake/release-formats/brand';

import {
  isReservedCredentialName,
  pluginCredentialProblem,
  reservedCredentialProblem,
} from '../../dist/credentials/reserved.js';
import { ConfigError, parseProjectConfig } from '../../dist/sites/config.js';
import { ENGINE_VARIABLES, SITE_CREDENTIAL_DEFAULTS } from '../../dist/sites/credential-env.js';
import { credentialsOf } from '../../dist/sources/source-credentials.js';

const RESERVED = [
  'FOLIWAKE_AUTH_SECRET',
  'FOLIWAKE_TOKEN',
  'FOLIWAKE_PREVIEW_SECRET',
  'FOLIWAKE_PREVIEW_TOKEN',
  'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY',
  'FOLIWAKE_S3_SECRET_KEY',
  'FOLIWAKE_RESEND_API_KEY',
  'FOLIWAKE_SHOP_SERVICE_TOKEN',
  'FOLIWAKE_GOOGLE_SA_KEY',
  'FOLIWAKE_',
  'ACME__PREVIEW_TOKEN',
  'GAIARE_DEV__PREVIEW_TOKEN',
  'OTEL_EXPORTER_OTLP_HEADERS',
];
const ALLOWED = [
  'GOOGLE_SA_KEY',
  'ACME__DRIVE_KEY',
  'ACME__CODE_TOKEN',
  'DOCS_GIT_TOKEN',
  'MY_PREVIEW_TOKEN',
  'FOLIWAKEX',
];

test('the rule: the FOLIWAKE_ prefix, a site preview token, the trace exporter; other names pass', () => {
  for (const name of RESERVED) assert.equal(isReservedCredentialName(name), true, name);
  for (const name of ALLOWED) assert.equal(isReservedCredentialName(name), false, name);
});

test('every variable the engine reads for itself is reserved, the site defaults too', () => {
  for (const name of [...ENGINE_VARIABLES, ...SITE_CREDENTIAL_DEFAULTS]) {
    assert.equal(isReservedCredentialName(envName(name)), true, envName(name));
  }
});

test('compared in upper case: a lower- or mixed-case spelling is reserved as well', () => {
  for (const name of [
    'foliwake_auth_secret',
    'Foliwake_Auth_Secret',
    'acme__preview_token',
    'otel_exporter_otlp_headers',
  ]) {
    assert.equal(isReservedCredentialName(name), true, name);
  }
});

test('the message names the field and the fix: a name of its own, stored with `credential set`', () => {
  const message = reservedCredentialProblem('FOLIWAKE_AUTH_SECRET', '"credentials.password"');
  assert.match(message, /^"credentials\.password": FOLIWAKE_AUTH_SECRET is reserved for Foliwake itself/);
  assert.match(message, /never given to a plugin; store the value under a name of its own/);
  assert.match(message, /foliwake credential set MYSITE__GOOGLE_SA_KEY/);
  assert.equal(reservedCredentialProblem('GOOGLE_SA_KEY', 'x'), null);
});

test('at resolution, a malformed name is refused too and never quoted (it may be the secret itself)', () => {
  for (const name of [' FOLIWAKE_AUTH_SECRET', 'FOLIWAKE_AUTH_SECRET\n', 'GOOGLE_SA_KEY ', 'secret-value', '']) {
    const problem = pluginCredentialProblem(name, 'credential variable');
    assert.equal(problem, 'credential variable is not a credential name (upper case, digits, underscore)', name);
  }
  assert.match(pluginCredentialProblem('ACME__PREVIEW_TOKEN', 'credential variable'), /preview token/);
  assert.equal(pluginCredentialProblem('GOOGLE_SA_KEY', 'credential variable'), null);
});

const site = (credentials) => ({
  version: 1,
  sites: [
    {
      id: 'acme',
      code: { root: '.', repository: null },
      sources: [
        { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } },
        { id: 'docs', plugin: 'google-docs', owns: ['/docs'], settings: { folderId: 'abc' }, credentials },
      ],
      storage: { endpoint: 'https://s3.example', bucket: 'acme-bucket' },
      stateDir: './.foliwake',
      liveHosts: ['acme.example'],
      previewBaseHost: 'preview.acme.example',
    },
  ],
});

async function loadProblems(raw) {
  try {
    await parseProjectConfig({ raw, file: '/x/foliwake.config.json', env: {} });
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.problems ?? [error.message];
  }
}

test('a configuration whose source names a reserved credential does not load: the problem names it', async () => {
  for (const name of [
    'FOLIWAKE_PREVIEW_TOKEN',
    'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY',
    'ACME__PREVIEW_TOKEN',
    'OTEL_EXPORTER_OTLP_HEADERS',
  ]) {
    const text = (await loadProblems(site({ serviceAccountKey: name }))).join('\n');
    const expected = new RegExp(`"credentials\\.serviceAccountKey": ${name} is reserved for Foliwake itself`);
    assert.match(text, expected, name);
  }
});

/** A provider that records every name it is asked for. */
function spyProvider(values) {
  const asked = [];
  const provider = {
    resolve: async ({ name }) => {
      asked.push(name);
      return values[name] ?? null;
    },
  };
  return { provider, asked };
}

const resolvedSource = (credentials) => ({
  ok: true,
  registered: { descriptor: { credentialSchema: [{ name: 'password', required: true }] } },
  source: { credentials },
});

test('at resolution, a reserved name that skipped the configuration check is refused, no backend asked', async () => {
  const values = { FOLIWAKE_AUTH_SECRET: 'the-server-sign-in-secret-0123456789' };
  for (const name of ['FOLIWAKE_AUTH_SECRET', 'foliwake_auth_secret', 'ACME__PREVIEW_TOKEN', ' FOLIWAKE_AUTH_SECRET']) {
    const { provider, asked } = spyProvider(values);
    const result = await credentialsOf(resolvedSource({ password: name }), provider, 'acme');
    assert.equal(result.ok, false, name);
    assert.ok(!JSON.stringify(result).includes(values.FOLIWAKE_AUTH_SECRET), 'the value never comes back');
    assert.deepEqual(asked, [], `${name}: no backend was asked`);
  }
});

test('at resolution, an ordinary name is still resolved', async () => {
  const { provider, asked } = spyProvider({ ACME__DOCS_PASSWORD: 'docs-password-value' });
  const result = await credentialsOf(resolvedSource({ password: 'ACME__DOCS_PASSWORD' }), provider, 'acme');
  assert.deepEqual(result, { ok: true, values: { password: 'docs-password-value' } });
  assert.deepEqual(asked, ['ACME__DOCS_PASSWORD']);
});
