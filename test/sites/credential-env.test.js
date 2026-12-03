// Credential variable names in configurations: a file
// may name only credential variables, never Foliwake's own variables or system
// ones, so it cannot turn an unrelated secret into a storage key, token or
// password sent to an address it names. Applies to every place a file names one.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { RemoteConfigError, checkEnvName } from '../../dist/server/remote-config.js';
import { parseIntegrationConfig } from '../../dist/integration/config.js';
import { ConfigError, parseProjectConfig } from '../../dist/sites/config.js';
import { ENGINE_VARIABLES, SITE_CREDENTIAL_DEFAULTS, credentialEnvProblem } from '../../dist/sites/credential-env.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');

test('accepted: names of their own, also the documented Foliwake defaults; refused: Foliwake settings and secrets, system variables', () => {
  for (const name of ['GADGET_S3_ACCESS_KEY', 'A_S3_SECRET', 'CF_ZONE_ID', 'SITE_PURGE_TOKEN', 'AWS_ACCESS_KEY_ID', 'FOLIWAKE_PREVIEW_TOKEN', 'FOLIWAKE_S3_ACCESS_KEY', 'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY', 'FOLIWAKE_PURGE_TOKEN', 'FOLIWAKE_PREVIEW_PASSWORD', 'FOLIWAKE_ULTRA_REVIEW_USER', 'FOLIWAKE_TEST_HOSTED_PREVIEW_TOKEN', 'DOCS_GIT_TOKEN', 'SITE_PURGE', 'DEMO_PW', 'T']) {
    assert.equal(credentialEnvProblem(name, 'x'), null, name);
  }
  const refused = {
    FOLIWAKE_TOKEN: /one of Foliwake's own variables/,
    FOLIWAKE_AUTH_SECRET: /one of Foliwake's own variables/,
    FOLIWAKE_RESEND_API_KEY: /one of Foliwake's own variables/,
    FOLIWAKE_ADMIN_TOKEN: /one of Foliwake's own variables/,
    FOLIWAKE_SERVER: /one of Foliwake's own variables/,
    PATH: /system variable/,
    HOME: /system variable/,
    SHELL: /system variable/,
    USER: /system variable/,
    LOGNAME: /system variable/,
    SSH_AUTH_SOCK: /system variable/,
    GIT_ASKPASS: /system variable/,
    NODE_OPTIONS: /system variable/,
    LC_ALL: /system variable/,
    GIT_TOKEN: /system variable/,
    GIT_CONFIG_VALUE_0: /system variable/,
    GIT_CONFIG_PARAMETERS: /system variable/,
    NPM_CONFIG_USERCONFIG: /system variable/,
    NODE_AUTH_TOKEN: /system variable/,
    PYTHONSTARTUP: /system variable/,
    RUBYOPT: /system variable/,
    PERL5OPT: /system variable/,
    BASH_ENV: /system variable/,
    JAVA_TOOL_OPTIONS: /system variable/,
    HTTPS_PROXY: /system variable/,
    'lower_key': /NAME of an environment variable/,
  };
  for (const [name, message] of Object.entries(refused)) assert.match(credentialEnvProblem(name, 'x') ?? '', message, name);
});

const site = (extra = {}, storage = {}) => ({ version: 1, sites: [{ id: 'a', code: { root: '.', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], storage: { endpoint: 'https://s3.example', bucket: 'b-bucket', ...storage }, stateDir: './.foliwake', liveHosts: ['a.example'], previewBaseHost: 'preview.a.example', ...extra }] });
const problems = async (raw) => {
  try {
    await parseProjectConfig({ raw, file: '/x/foliwake.config.json', env: {} });
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.problems ?? [error.message];
  }
};

test('the project configuration refuses them in storage keys, preview token, cache tokens and source credentials', async () => {
  const text = async (raw) => (await problems(raw)).join('\n');
  assert.match(await text(site({}, { accessKeyEnv: 'FOLIWAKE_TOKEN', secretKeyEnv: 'PATH' })), /"storage\.accessKeyEnv": FOLIWAKE_TOKEN is one of Foliwake's own variables[\s\S]*"storage\.secretKeyEnv": PATH is a system variable/);
  assert.match(await text(site({ previewTokenEnv: 'FOLIWAKE_AUTH_SECRET' })), /"previewTokenEnv": FOLIWAKE_AUTH_SECRET/);
  assert.match(await text(site({ cache: { purgeTokenEnv: 'HOME' } })), /"cache\.purgeTokenEnv": HOME/);
  assert.match(await text(site({ cache: { providers: [{ type: 'varnish', purgeTokenEnv: 'FOLIWAKE_RESEND_API_KEY' }] } })), /"cache\.providers\[0\]\.purgeTokenEnv": FOLIWAKE_RESEND_API_KEY/);
  const sources = site({ sources: [{ id: 'docs', plugin: 'google-docs', owns: ['/'], settings: { folderId: 'abc' }, credentials: { serviceAccount: 'FOLIWAKE_TOKEN' } }] });
  assert.match(await text(sources), /credentials\.serviceAccount.*FOLIWAKE_TOKEN is one of Foliwake's own variables/);
  assert.deepEqual(await problems(site({ previewTokenEnv: 'A_PREVIEW_TOKEN' }, { accessKeyEnv: 'A_S3_KEY', secretKeyEnv: 'A_S3_SECRET' })), [], 'ordinary names pass');
});

test('foliwake.remote.json refuses them as the preview password', () => {
  assert.throws(() => checkEnvName('FOLIWAKE_TOKEN', 'preview.auth.passwordEnv'), (error) => error instanceof RemoteConfigError && /Foliwake's own variables/.test(error.message));
  assert.equal(checkEnvName('FOLIWAKE_PREVIEW_PASSWORD', 'preview.auth.passwordEnv'), 'FOLIWAKE_PREVIEW_PASSWORD');
});

test('every variable the engine reads is classified (engine setting or site credential default)', () => {
  const unclassified = [];
  for (const file of readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith('.ts'))) {
    const text = readFileSync(path.join(SRC, file), 'utf8');
    for (const pattern of [/\bsetting\('([A-Z0-9_]+)'/g, /\benvName\('([A-Z0-9_]+)'/g, /\bget\('([A-Z0-9_]+)'/g, /\benv(?:\.|\[')FOLIWAKE_([A-Z0-9_]+)/g]) {
      for (const [, name] of text.matchAll(pattern)) if (!ENGINE_VARIABLES.has(name) && !SITE_CREDENTIAL_DEFAULTS.has(name)) unclassified.push(`${name} (${file})`);
    }
  }
  assert.deepEqual(unclassified, [], 'add each to ENGINE_VARIABLES or, if sites may name it as a credential, SITE_CREDENTIAL_DEFAULTS in src/sites/credential-env.ts');
});

test('non-string names are refused in every credential field, before any coercion (["FOLIWAKE_TOKEN"] would read that variable)', async () => {
  const array = ['FOLIWAKE_TOKEN'];
  const cases = {
    'storage.accessKeyEnv': site({}, { accessKeyEnv: array, secretKeyEnv: 'A_S3_SECRET' }),
    previewTokenEnv: site({ previewTokenEnv: array }),
    'cache.purgeTokenEnv': site({ cache: { purgeTokenEnv: array } }),
    'cache.zoneIdEnv': site({ cache: { provider: 'cloudflare', zoneIdEnv: array, purgeTokenEnv: 'CF_PURGE_TOKEN' } }),
    'cache.providers[0].purgeTokenEnv': site({ cache: { providers: [{ type: 'varnish', purgeTokenEnv: array }] } }),
    'cache.providers[0].zoneIdEnv': site({ cache: { providers: [{ type: 'cloudflare', zoneIdEnv: array, purgeTokenEnv: 'CF_PURGE_TOKEN' }] } }),
  };
  for (const [field, raw] of Object.entries(cases)) {
    const text = (await problems(raw)).join('\n');
    assert.ok(text.includes(`"${field}" must be the NAME of an environment variable as a string`), `${field}: ${text}`);
  }
  for (const value of [{ name: 'X_TOKEN' }, 7, null]) assert.match((await problems(site({ cache: { purgeTokenEnv: value } }))).join('\n'), /"cache\.purgeTokenEnv" must be the NAME/);
  assert.throws(() => checkEnvName(['FOLIWAKE_TOKEN'], 'preview.auth.passwordEnv'), RemoteConfigError);
});

test('the variable names of the production configuration stay valid (server check 2026-11-10)', async () => {
  const production = {
    version: 1,
    sites: [
      { id: 'ultra', code: { root: '.', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], storage: { endpoint: 'https://s3.example', bucket: 'ultra-bucket', accessKeyEnv: 'AWS_ACCESS_KEY_ID', secretKeyEnv: 'AWS_SECRET_ACCESS_KEY' }, stateDir: './state/ultra', liveHosts: ['demo.example'], previewBaseHost: 'preview.example', previewTokenEnv: 'FOLIWAKE_PREVIEW_TOKEN', cache: { purgeTokenEnv: 'FOLIWAKE_PURGE_TOKEN' } },
      { id: 'gadget', code: { root: '.', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], storage: { endpoint: 'https://s3.example', bucket: 'gadget-bucket', accessKeyEnv: 'AWS_ACCESS_KEY_ID', secretKeyEnv: 'AWS_SECRET_ACCESS_KEY' }, stateDir: './state/gadget', liveHosts: ['gadget.example'], previewBaseHost: 'preview.gadget.example', previewTokenEnv: 'FOLIWAKE_PREVIEW_TOKEN', cache: { purgeTokenEnv: 'FOLIWAKE_GADGET_PURGE_TOKEN' } },
    ],
  };
  assert.deepEqual(await problems(production), []);
  const integration = parseIntegrationConfig({
    version: 1,
    server: { port: 0 },
    connections: [{ id: 'ultra', site: 'ultra', sourceId: 'drupal', languages: ['en'], serviceTokenEnv: 'FOLIWAKE_SERVICE_TOKEN', freshness: { baseUrl: 'https://drupal.example', tokenEnv: 'FOLIWAKE_FRESHNESS_TOKEN' }, review: { basicUserEnv: 'FOLIWAKE_REVIEW_USER', basicPasswordEnv: 'FOLIWAKE_REVIEW_PASSWORD' }, drupalOrigin: 'https://drupal.example' }],
  }, 'integration.json');
  assert.equal(integration.connections.length, 1);
  for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'FOLIWAKE_PREVIEW_TOKEN', 'FOLIWAKE_PURGE_TOKEN', 'FOLIWAKE_GADGET_PURGE_TOKEN', 'FOLIWAKE_REVIEW_USER', 'FOLIWAKE_REVIEW_PASSWORD', 'FOLIWAKE_SERVICE_TOKEN', 'FOLIWAKE_FRESHNESS_TOKEN']) {
    assert.equal(credentialEnvProblem(name, 'x'), null, name);
  }
});
