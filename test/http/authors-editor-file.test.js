import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { editorFileSite } from '../core/editor-file-site.js';
import { keyFor, OWNER, startTestApi } from './helpers.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);

describe('authors.editorFile over plain HTTP with an extension sign-in key', () => {
  let f;
  let api;
  let key;
  let release;
  let account;
  before(async () => {
    f = await editorFileSite();
    release = await f.release({ 'editor/labels/en/1.2.png': PNG });
    await f.select(release);
    api = await startTestApi({
      runtime: f.runtime,
      setup(accounts) {
        accounts.store.ensureOrganization('acme', 'Acme');
        account = accounts.store.accountByEmail(OWNER).id;
        accounts.store.setMembership('acme', account, { role: 'author', sites: ['acme'] });
      },
    });
    key = await keyFor(api, OWNER, 'foliwake-extension/0.2.0');
  });
  after(async () => {
    await api?.close();
    await f?.close();
  });

  async function get(input, token = key) {
    const query = encodeURIComponent(JSON.stringify(input));
    return fetch(`${api.base}/api/rpc/authors.editorFile?input=${query}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  }

  test('extension key returns base64 through the engine API without accessing the site host', async () => {
    const response = await get({ site: 'acme', path: 'labels/en/1.2.png' });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result.data, {
      release,
      path: 'labels/en/1.2.png',
      mediaType: 'image/png',
      bytes: PNG.toString('base64'),
    });
  });

  test('path, missing file, site scope and authentication errors retain their core categories', async () => {
    for (const [input, token, status, category] of [
      [{ site: 'acme', path: '../a.png' }, key, 400, 'invalid'],
      [{ site: 'acme', path: 'missing.png' }, key, 404, 'not_found'],
      [{ site: 'other', path: 'labels/en/1.2.png' }, key, 403, 'forbidden'],
      [{ site: 'acme', path: 'labels/en/1.2.png' }, null, 401, 'unauthorized'],
    ]) {
      const response = await get(input, token);
      assert.equal(response.status, status);
      assert.equal((await response.json()).error.data.coreError.category, category);
    }
  });

  test('the account losing preview permission takes effect on the same extension key', async () => {
    api.auth.accounts.store.removeMembership('acme', account);
    const response = await get({ site: 'acme', path: 'labels/en/1.2.png' });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.data.coreError.code, 'FORBIDDEN');
  });
});
