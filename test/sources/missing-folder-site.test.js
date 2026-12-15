// A site with storage (a folder store) whose local Markdown source lost its folder: what the checks, a
// preview and the dashboard answer, and that the earlier preview stays as it was.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { openStore } from '../../dist/store/index.js';
import { signIn, startAdmin } from '../admin/helpers.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { makeProject } from '../publish/sites-helpers.js';
import { coreErrorOf } from '../core/helpers.js';

const PRIVATE_FOLDER = 'Client Acme secret pages';
const PRIVATE_WORDS = /Acme|secret pages/;
const PAGE = '---\nid: note\npath: /o/note\ntitle: Note\n---\n\n# Note\n\nA note.\n';

describe('a site whose source folder is gone', { timeout: 180_000 }, () => {
  let storage;
  let project;
  let runtime;
  let core;
  let admin;
  let folder;

  before(async () => {
    storage = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-missing-folder-')));
    project = await makeProject({ ids: ['one', 'two'], endpoint: pathToFileURL(storage).href });
    folder = path.join(project.root, PRIVATE_FOLDER);
    await mkdir(folder);
    await writeFile(path.join(folder, 'note.md'), PAGE);
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    const other = { id: 'other', plugin: 'local-markdown', owns: ['/o'], settings: { root: `./${PRIVATE_FOLDER}` } };
    const mapped = { ...other, mappings: [{ match: 'draft.md', ignore: true }] };
    config.sites[0].sources = [{ ...mapped, owns: ['/'] }];
    config.sites[1].sources[0].owns = ['=/', '/help'];
    await rm(path.join(project.root, 'two-content', 'questions.md'), { force: true });
    config.sites[1].sources.push(mapped);
    await writeFile(project.file, JSON.stringify(config));
    for (const site of ['one', 'two']) {
      const prepared = await codePrepareThroughCore({ configFile: project.file, site });
      assert.equal(prepared.code, 0, JSON.stringify(prepared.json.error));
    }
    runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
    core = createOperatorCaller(runtime);
  });
  afterEach(() => rename(`${folder} moved`, folder).catch(() => {}));
  after(async () => {
    try {
      await admin?.stop();
      if (runtime) await closeCore(runtime);
    } finally {
      await project?.cleanup();
      await rm(storage, { recursive: true, force: true });
    }
  });

  const loseFolder = () => renameSync(folder, `${folder} moved`);
  const previewOf = async (site) => {
    const got = await openStore(project.site(site).store).get('refs/preview.json');
    return got.status === 'ok' ? got.body.toString('utf8') : null;
  };
  const build = (site, linkIntent) =>
    runtime.runContent(site, { kind: 'preview', pages: null, requestedBy: 'test', wait: true, linkIntent });

  for (const [layout, site] of [
    ['the only source', 'one'],
    ['one of two sources', 'two'],
  ]) {
    test(`${layout}: the checks and the preview refuse, and the earlier preview stays`, async () => {
      const first = await build(site);
      assert.ok(['committed', 'done'].includes(first.result.state), JSON.stringify(first.result));
      const before = await previewOf(site);
      loseFolder();
      const questions = [
        () => core.content.changes({ site, input: { kind: 'workspace' } }),
        () => core.sources.mappingsCheck({ site }),
      ];
      for (const ask of questions) {
        const { coreError } = await coreErrorOf(ask());
        assert.equal(coreError.code, 'SOURCE_FOLDER_MISSING');
        assert.match(coreError.message, /source "other" does not exist/);
        assert.doesNotMatch(coreError.message, PRIVATE_WORDS);
      }
      await assert.rejects(build(site), { code: 'SOURCE_FOLDER_MISSING' });
      assert.equal(await previewOf(site), before);
    });
  }

  test('a mappings check without a source reads only sources with mappings', async () => {
    await rename(path.join(project.root, 'two-content'), path.join(project.root, 'two-content moved'));
    try {
      const { sources } = await core.sources.mappingsCheck({ site: 'two' });
      assert.deepEqual(
        sources.map(({ source }) => source),
        ['other'],
      );
    } finally {
      await rename(path.join(project.root, 'two-content moved'), path.join(project.root, 'two-content'));
    }
  });

  test('a folder that goes between the check and the copy: refused, and the earlier preview stays', async () => {
    await build('one');
    const before = await previewOf('one');
    const { result } = await build('one', loseFolder);
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.code, 'PUBLISH_CONTENT_MISSING');
    assert.doesNotMatch(result.message, PRIVATE_WORDS);
    assert.equal(await previewOf('one'), before);
  });

  test('the dashboard job names the source and never the folder', async () => {
    admin = await startAdmin(project.file);
    const client = await signIn(admin);
    loseFolder();
    for (const site of ['one', 'two']) {
      const started = await client.post(`/api/sites/${site}/preview`, {});
      assert.equal(started.status, 202, started.text);
      const job = await finished(client, site, started.json.job.id);
      assert.equal(job.json.state, 'failed', job.text);
      assert.match(job.text, /SOURCE_FOLDER_MISSING/);
      assert.match(job.json.message, /source "other" does not exist/);
      assert.doesNotMatch(job.text, PRIVATE_WORDS);
    }
  });

  async function finished(client, site, id) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const answer = await client.get(`/api/sites/${site}/operations/${id}`);
      if (answer.json.state !== 'running') return answer;
      assert.ok(Date.now() < deadline, `the job still runs: ${answer.text}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});
