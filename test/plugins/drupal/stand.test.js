// READ-ONLY checks against the real Drupal 11 Ultra stand (env-gated: runs
// only when the stand answers at FOLIWAKE_TEST_DRUPAL_URL, default
// http://127.0.0.1:8888; skipped otherwise, e.g. in the Linux container).
// Through the real engine (registry, coordinator, approved fetch with the
// operator allowlist, host ledger): every published article in en and es
// with its image, both list pages, an unchanged resync, the connection
// check, and — when DRUPAL_UMAMI_READER_USER / _PASSWORD are set — the same
// with HTTP Basic credentials, which never appear in any output.
// Nothing in Drupal is changed by this file.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { checkSourceConnection, syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { installed, removeDir, tempDir } from './helpers.js';

const BASE = process.env.FOLIWAKE_TEST_DRUPAL_URL ?? 'http://127.0.0.1:8888';
const reachable = await fetch(`${BASE}/jsonapi`, { signal: AbortSignal.timeout(2000) }).then((r) => r.status === 200, () => false);
const skip = reachable ? false : `the Drupal stand is not reachable at ${BASE} (env-gated; set FOLIWAKE_TEST_DRUPAL_URL)`;
const USER_VAR = 'DRUPAL_UMAMI_READER_USER';
const PASSWORD_VAR = 'DRUPAL_UMAMI_READER_PASSWORD';
const withCredentials = Boolean(process.env[USER_VAR] && process.env[PASSWORD_VAR]);

describe('the Ultra stand (read-only)', { skip }, () => {
  let registry;
  const dirs = [];
  before(async () => {
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  });
  after(() => Promise.all(dirs.map(removeDir)));

  for (const credentialed of [false, true]) {
    test(`${credentialed ? 'HTTP Basic (reader role)' : 'anonymous'}: 8 + 8 articles with images and two list pages; unchanged resync; connection check`, { skip: credentialed && !withCredentials ? `${USER_VAR}/${PASSWORD_VAR} not set` : false }, async () => {
      const dir = await tempDir('stand');
      dirs.push(dir);
      const host = new URL(BASE).hostname;
      const site = makeSite({
        dir,
        registry,
        sources: [{ id: 'ultra', plugin: 'drupal', owns: ['/articles', '/es'], settings: { baseUrl: BASE, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] }, operator: { allowPrivateHosts: [host] }, ...(credentialed ? { credentials: { username: USER_VAR, password: PASSWORD_VAR } } : {}) }],
      });
      const env = credentialed ? { [USER_VAR]: process.env[USER_VAR], [PASSWORD_VAR]: process.env[PASSWORD_VAR] } : {};
      const logs = [];
      const options = { registry, env, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: null }), log: (_l, m) => logs.push(m) };
      const started = Date.now();
      const first = await syncSource(site, 'ultra', options);
      const firstMs = Date.now() - started;
      assert.equal(first.status, 'selected', `${first.code}: ${first.message} ${JSON.stringify(first.diagnostics)}`);
      const docs = first.items.map((i) => i.document).sort();
      assert.equal(docs.filter((d) => d.startsWith('en/node-')).length, 8);
      assert.equal(docs.filter((d) => d.startsWith('es/node-')).length, 8);
      assert.ok(docs.includes('en/list.md') && docs.includes('es/list.md'));
      assert.ok(first.items.every((i) => i.path === '/articles' || i.path === '/es/articles' || /^\/(es\/)?articles\/[a-z0-9-]+$/.test(i.path)), JSON.stringify(first.items.map((i) => i.path)));
      assert.deepEqual(first.diagnostics.filter((d) => d.severity === 'error'), []);
      // Every article page carries its image (16 files: Ultra's es media translations have their own files).
      const files = path.join(site.stateDir, 'sources', 'ultra');
      const media = [];
      const walk = async (d) => {
        for (const e of await readdir(d, { withFileTypes: true })) {
          if (e.isDirectory()) await walk(path.join(d, e.name));
          else if (/\/media\/[0-9a-f-]{36}\.jpg$/.test(path.join(d, e.name))) media.push(e.name);
        }
      };
      await walk(files);
      assert.equal(new Set(media).size, 16, `16 distinct images in the snapshot (${new Set(media).size})`);

      const second = await syncSource(site, 'ultra', options);
      assert.equal(second.status, 'unchanged', `${second.code}: ${second.message}`);
      assert.equal(second.snapshot, first.snapshot);

      await mkdir(path.join(dir, 'checks'));
      const check = await checkSourceConnection(site, 'ultra', { ...options, scratchDir: path.join(dir, 'checks') });
      assert.equal(check.ok, true, JSON.stringify(check.diagnostics));

      if (credentialed) {
        const everything = JSON.stringify([first, second, check, logs]) + (await readFile(path.join(files, 'selected.json'), 'utf8'));
        assert.ok(!everything.includes(process.env[PASSWORD_VAR]), 'the password never appears');
        assert.ok(!everything.includes(Buffer.from(`${process.env[USER_VAR]}:${process.env[PASSWORD_VAR]}`).toString('base64')), 'nor the encoded header');
      }
      console.log(`# ultra stand (${credentialed ? 'basic' : 'anonymous'}): first sync ${first.items.length} pages in ${firstMs} ms; resync unchanged`);
    });
  }
});
