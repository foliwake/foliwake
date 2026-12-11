// The exported token provider (`@foliwake/google-docs/auth`, shared with
// google-drive-markdown) accepts only read-only scopes: checked and copied
// (frozen) when the provider is created, before any request. No network: the
// fake Google of helpers.js.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { fakeSecretRegistry, makeGoogle, makeOp, makeServiceAccount } from './helpers.js';
import { pluginDir } from './installed.js';

const auth = await import(pathToFileURL(path.join(pluginDir, 'dist', 'auth.js')).href);
const { createSecretRegistry } = await import(pathToFileURL(path.join(pluginDir, 'dist', 'secrets.js')).href);

const secrets = () => createSecretRegistry({ registerSecret: fakeSecretRegistry().registerSecret });

test('readOnlyScopes: a non-empty list of distinct read-only scopes, returned as a frozen copy', () => {
  const list = [auth.SCOPE_DRIVE_READONLY];
  const copy = auth.readOnlyScopes(list);
  assert.deepEqual(copy, list);
  assert.notEqual(copy, list);
  assert.ok(Object.isFrozen(copy));
  for (const bad of [[], 'https://www.googleapis.com/auth/drive.readonly', null, ['https://www.googleapis.com/auth/drive'], ['https://www.googleapis.com/auth/documents'], [auth.SCOPE_DRIVE_READONLY, auth.SCOPE_DRIVE_READONLY], [7], [auth.SCOPE_DOCUMENTS, 'https://www.googleapis.com/auth/drive.file']]) {
    assert.throws(() => auth.readOnlyScopes(bad), TypeError, JSON.stringify(bad));
  }
});

test('createTokenProvider refuses a writable or empty scope list before any request', () => {
  const sa = makeServiceAccount();
  for (const bad of [['https://www.googleapis.com/auth/drive'], [], ['https://www.googleapis.com/auth/cloud-platform']]) {
    assert.throws(() => auth.createTokenProvider('service-account', { serviceAccountKey: sa.json }, secrets(), bad), TypeError, JSON.stringify(bad));
  }
});

test('the requested scopes are copied: changing the caller\'s array later never changes the assertion', async () => {
  const sa = makeServiceAccount();
  const google = makeGoogle({ files: {}, docs: {}, images: {} }, sa); // asserts the claim is exactly the default read-only pair
  const scopes = [...auth.SCOPES];
  const tokens = auth.createTokenProvider('service-account', { serviceAccountKey: sa.json }, secrets(), scopes);
  scopes.push('https://www.googleapis.com/auth/drive');
  scopes[0] = 'https://www.googleapis.com/auth/drive';
  const token = await tokens.get(makeOp(google.fetch).op);
  assert.match(token, /^ya29\.fixture-access-token-/);
  const form = new URLSearchParams(google.requests.find((r) => r.url === 'https://oauth2.googleapis.com/token').body);
  const claims = JSON.parse(Buffer.from(String(form.get('assertion')).split('.')[1], 'base64url').toString());
  assert.equal(claims.scope, auth.SCOPES.join(' '));
});
