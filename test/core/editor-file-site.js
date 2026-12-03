// Real filesystem storage, with immutable code manifests and mutable live/preview references.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import {
  codeFileKey,
  codeReleaseId,
  codeReleaseKey,
  newSiteReleaseId,
  refKey,
  siteReleaseKey,
} from '../../dist/publish/records.js';
import { ensureBucket, openStore, removeLocalBucket } from '../../dist/store/index.js';

export async function editorFileSite() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-editor-file-'));
  const config = { endpoint: pathToFileURL(dir).href, bucket: 'editor', region: 'local' };
  const store = openStore(config);
  await ensureBucket(store);
  let settingsReads = 0;
  const runtime = {
    logDetail() {},
    async sites() {
      return ['acme', 'other'].map((id) => ({ id, org: 'acme', privateValues: { words: [] } }));
    },
    async siteSettings() {
      settingsReads += 1;
      return { id: 'acme', store: config, configFile: 'test.json' };
    },
  };

  async function put(key, bytes) {
    const old = await store.get(key);
    const result =
      old.status === 'ok' ? await store.putIfMatch(key, bytes, old.token) : await store.putCreateOnly(key, bytes);
    assert.ok(['ok', 'created'].includes(result.status));
  }

  async function release(files) {
    const record = {
      schema: 'code-release/1',
      html_contract: 2,
      shell: 'shell.json',
      component_assets: 'components/components.json',
      files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, digestBytes(bytes)])),
    };
    const id = codeReleaseId(record);
    await put(codeReleaseKey(id), canonicalBytes(record));
    for (const [name, bytes] of Object.entries(files)) await put(codeFileKey(id, name), bytes);
    return id;
  }

  async function select(code, channel = 'live') {
    const id = newSiteReleaseId();
    const operation = `op_${randomBytes(16).toString('hex')}`;
    const now = new Date().toISOString();
    await put(
      siteReleaseKey(id, channel === 'preview' ? 'preview/' : ''),
      canonicalBytes({
        schema: 'site-release/1',
        site: 'acme',
        content_release: `cr_${'0'.repeat(64)}`,
        code_release: code,
        html_contract: 2,
        parent: null,
        operation: { id: operation, kind: 'promotion', pages: [] },
        created_at: now,
      }),
    );
    await put(
      refKey(channel),
      canonicalBytes({
        schema: 'site-ref/1',
        site: 'acme',
        channel,
        generation: 1,
        site_release: id,
        operation,
        committed_at: now,
      }),
    );
  }

  return {
    runtime,
    store,
    put,
    release,
    select,
    settingsReads: () => settingsReads,
    async close() {
      await removeLocalBucket(store);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
