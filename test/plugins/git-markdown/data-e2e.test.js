// Data files from a Git source, end to end on an ISOLATED test site: a fresh foliwake-test-* bucket on the local
// SeaweedFS (127.0.0.1:8333), the git-markdown package registered through foliwake.plugins.json, a site with
// `files`, a GitHub repository on the forge emulator whose page links a GeoJSON file with a companion (branch
// `demo`, subfolder `content`).
//
//   sync (coordinator + acquisition, TEST-ONLY seam) → preview → publish (CLI command layer, in-process) → the
//   live entry lists the data file and its companion in `metadata.files`, and both are stored at
//   media/<sha256>.<ext>.
//
// Skipped (not failed) when SeaweedFS is not reachable or FOLIWAKE_SKIP_STORE=1.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import { runCommand } from '../../../dist/cli/commands.js';
import { publishedPagesReader } from '../../../dist/operations/site-content.js';
import { loadProjectConfig } from '../../../dist/sites/config.js';
import { dataExtensionsOption } from '../../../dist/sites/file-settings.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSources } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { createS3Store } from '../../../dist/store/index.js';
import { codePrepareThroughCore } from '../../helpers/core-sync.js';
import { makeProject } from '../../publish/sites-helpers.js';
import { deleteTestBucket } from '../../store/helpers.js';
import { startForge } from './forge.js';
import { PACKAGE_NAME, installPlugin, page } from './helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(
  () => true,
  () => false,
);
const skip =
  process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable
    ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1'
    : false;
const SITE = 'gd';
const PROJECT = 'acme/geo-site';
const GEOJSON = JSON.stringify({
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: { name: 'School 1' }, geometry: { type: 'Point', coordinates: [24, 55] } }],
});
const RECORD = JSON.stringify({
  schema: 'data-companions/1',
  companions: [{ file: 'schools.shp.zip', kind: 'shapefile-zip' }],
});
const ZIP = 'PK-zip-bytes';
const sha = (text) => createHash('sha256').update(text).digest('hex');

describe('git-markdown data files end to end: sync → preview → publish → release', { skip }, () => {
  let project;
  let forge;
  let registry;

  const store = () => createS3Store(project.site(SITE).store);
  const getBytes = async (key) => {
    const got = await store().get(key);
    return got.status === 'ok' ? got.body : null;
  };
  async function liveEntries() {
    const ref = JSON.parse(await getBytes('refs/live.json'));
    const sr = JSON.parse(await getBytes(`site-releases/${ref.site_release}.json`));
    const release = sr.content_release;
    return { release, entries: JSON.parse(await getBytes(`content-releases/${release}.json`)).entries };
  }
  async function cli(name, args, extra = {}) {
    const lines = [];
    const log = console.log;
    console.log = (...v) => lines.push(v.join(' '));
    try {
      const code = await runCommand({
        name,
        args,
        options: { config: project.file, site: SITE, json: true, ...extra },
      });
      return { code, json: lines.length ? JSON.parse(lines.join('\n')) : null };
    } finally {
      console.log = log;
    }
  }
  // Sync as the CLI does (site, published pages, the site's data extensions), plus the TEST-ONLY seam.
  async function sync() {
    const loaded = await loadProjectConfig({ file: project.file, env: process.env });
    const site = loaded.sites.get(SITE);
    const options = {
      registry,
      publishedPages: publishedPagesReader(site),
      hostLedger: new HostLedger({ dir: null }),
      testSeams: { acquisition: forge.seam },
      acquisition: { idleMs: 5000 },
      minFreeBytes: 0,
      ...dataExtensionsOption(site.data),
    };
    const [result] = await syncSources(site, ['docs'], options);
    return result;
  }

  async function registerPlugin() {
    const { registryFile } = await installPlugin(project.root);
    const list = { version: 1, plugins: [{ package: PACKAGE_NAME }] };
    await writeFile(registryFile, JSON.stringify(list, null, 2));
    process.env.FOLIWAKE_PLUGINS = registryFile;
    process.env.FOLIWAKE_SETTLE_DELAY_MS = '20';
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryFile } });
    assert.deepEqual(registry.problems, []);
  }

  async function configureSite() {
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    const docs = {
      id: 'docs',
      plugin: 'git-markdown',
      owns: ['/schools'],
      settings: { repository: `https://github.com/${PROJECT}`, branch: 'demo', subfolder: 'content' },
    };
    config.sites = config.sites.map((site) => ({
      ...site,
      sources: [
        {
          id: 'content',
          plugin: 'local-markdown',
          owns: ['=/', '/help', '/questions'],
          settings: site.sources[0].settings,
        },
        docs,
      ],
      files: {},
    }));
    await writeFile(project.file, JSON.stringify(config, null, 2));
  }

  before(async () => {
    project = await makeProject({ ids: [SITE] });
    assert.ok(project.site(SITE).store.bucket.startsWith('foliwake-test-'), 'a fresh test bucket');
    await registerPlugin();
    forge = await startForge();
    const body = '[Schools](../data/schools.geojson)';
    await forge.repos.create(
      PROJECT,
      {
        'content/schools/en.md': page('schools-en', 'Schools', body, { path: '/schools' }),
        'content/data/schools.geojson': GEOJSON,
        'content/data/schools.geojson.companions.json': RECORD,
        'content/data/schools.shp.zip': ZIP,
      },
      { branch: 'demo' },
    );
    await configureSite();
  });

  after(async () => {
    delete process.env.FOLIWAKE_PLUGINS;
    delete process.env.FOLIWAKE_SETTLE_DELAY_MS;
    await forge?.close();
    if (!project) return;
    await deleteTestBucket(project.site(SITE).store);
    await project.cleanup();
  });

  test('the GeoJSON and its companion reach the live release and the store', async () => {
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: SITE })).code, 0);
    const synced = await sync();
    assert.equal(synced.status, 'selected', `${synced.code}: ${synced.message} ${JSON.stringify(synced.diagnostics)}`);
    const pageId = synced.items.find((i) => i.document === 'schools/en.md').page_id;

    const preview = await cli('preview', [pageId]);
    assert.equal(preview.code, 0, JSON.stringify(preview.json));
    const previewRelease = JSON.parse(await getBytes('refs/preview.json')).site_release;
    const published = await cli('publish', [pageId], { expect: previewRelease });
    assert.equal(published.code, 0, JSON.stringify(published.json));

    const { entries } = await liveEntries();
    // Data paths are content-root paths: below the source's folder (`docs/`) in the merged site.
    const data = entries['/schools'].metadata.files['docs/data/schools.geojson'];
    assert.equal(data.sha256, sha(GEOJSON));
    assert.equal(data.kind, 'geojson');
    assert.deepEqual(
      data.companions.map((c) => [c.name, c.sha256]),
      [['docs/data/schools.shp.zip', sha(ZIP)]],
    );
    assert.equal((await getBytes(`media/${sha(GEOJSON)}.geojson`)).toString('utf8'), GEOJSON);
    assert.equal((await getBytes(`media/${sha(ZIP)}.zip`)).toString('utf8'), ZIP);
  });
});
