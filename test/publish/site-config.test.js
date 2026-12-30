// site.yaml: strict parsing, captured in the code release like access.yaml, not served,
// read by `check`, `dev` (the site code reader) and by stored code releases.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { DEFAULT_SITE_CONFIG, SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { startOrigin } from '@foliwake/origin/server';
import { readSiteCode } from '../../dist/content/site-code.js';
import { readCodeAuthoring, verifyCodeArtifact } from '../../dist/publish/code.js';
import { captureRevision } from '../../dist/publish/git.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, readJson } from './helpers.js';

after(cleanupAll);

const parse = (text) => parseSiteConfig(Buffer.from(text));

function commitSite(ws) {
  git(ws, 'add', SITE_FILE);
  commitCode(ws, 'site');
}

test('a valid file gives the default dialect; no authoring key gives no default', () => {
  assert.equal(parse('version: 1\nauthoring: blocks-v3\n').config.authoring, 'blocks-v3');
  assert.equal(parse('version: 1\nauthoring: blocks-v2\n').config.authoring, 'blocks-v2');
  assert.deepEqual(parse('version: 1\n').config, DEFAULT_SITE_CONFIG);
});

test('`pageImage: first` is read; without the key it is off', () => {
  assert.equal(parse('version: 1\npageImage: first\n').config.pageImage, 'first');
  assert.equal(parse('version: 1\n').config.pageImage, null);
});

test('invalid files are refused, naming the problem', () => {
  for (const [text, expected] of [
    ['authoring: blocks-v3\n', /version/],
    ['version: 2\nauthoring: blocks-v3\n', /version/],
    ['version: "1"\n', /version/],
    ['version: 1\nauthoring:\n', /authoring/],
    ['version: 1\nauthoring: ""\n', /authoring/],
    ['version: 1\nauthoring: blocks-v9\n', /blocks-v9/],
    ['version: 1\nauthoring: [blocks-v3]\n', /authoring/],
    ['version: 1\ntheme: dark\n', /unknown key "theme"/],
    ['version: 1\npageImage: largest\n', /pageImage: unknown value "largest"; allowed: first/],
    ['version: 1\npageImage:\n', /pageImage: unknown value null/],
    ['version: 1\npageImage: [first]\n', /pageImage: unknown value/],
    ['- a\n', /mapping/],
    ['', /mapping/],
    ['version: 1\nversion: 1\n', /./],
  ]) {
    const { problems, config } = parse(text);
    assert.equal(config, undefined, text);
    assert.match(problems.join('\n'), expected, text);
  }
  assert.ok(parseSiteConfig(new Uint8Array([0xff, 0xfe])).problems, 'not UTF-8');
  assert.ok(parse(`version: 1\n# ${'x'.repeat(70 * 1024)}\n`).problems, 'too large');
});

test('the site code reader gives the default, and reports an invalid file as an issue of site.yaml', async () => {
  const ws = await makeWorkspace({ git: false, content: false });
  assert.equal((await readSiteCode(ws)).authoringDefault, null, 'no file: no default');
  await writeFile(path.join(ws, SITE_FILE), 'version: 1\nauthoring: blocks-v3\n');
  const valid = await readSiteCode(ws);
  assert.equal(valid.authoringDefault, 'blocks-v3');
  assert.deepEqual(valid.issues, []);
  await writeFile(path.join(ws, SITE_FILE), 'version: 1\nauthoring: nope\n');
  const invalid = await readSiteCode(ws);
  assert.equal(invalid.authoringDefault, null);
  assert.equal(invalid.issues.length, 1);
  assert.equal(invalid.issues[0].code, 'SITE_CONFIG_INVALID');
  assert.equal(invalid.issues[0].file, SITE_FILE);
  assert.match(invalid.issues[0].message, /nope/);
});

test('a committed site.yaml is captured, and a dirty one blocks the capture', async () => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, SITE_FILE), 'version: 1\nauthoring: blocks-v3\n');
  await assert.rejects(captureRevision({ cwd: ws }), { code: 'CODE_INPUTS_DIRTY' });
  commitSite(ws);
  const captured = await captureRevision({ cwd: ws });
  assert.equal(captured.files.get(SITE_FILE).toString('utf8'), 'version: 1\nauthoring: blocks-v3\n');
});

test('a code release with an invalid site.yaml is refused; a valid one lists it and reads back its default', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  await publisher.init({ requestedBy: 'test' });

  await writeFile(path.join(ws, SITE_FILE), 'version: 1\nauthoring: blocks-v3\ntheme: dark\n');
  commitSite(ws);
  const refused = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(refused.code, 'CODE_RELEASE_INVALID');
  assert.match(refused.message, /SITE_CONFIG_INVALID site\.yaml.*theme/);

  await writeFile(path.join(ws, SITE_FILE), 'version: 1\nauthoring: blocks-v3\n');
  commitSite(ws);
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const record = await readJson(store, `code-releases/${prepared.codeRelease}.json`);
  assert.ok(Object.hasOwn(record.files, SITE_FILE));
  assert.equal(await readCodeAuthoring(store, prepared.codeRelease), 'blocks-v3');
  assert.equal((await verifyCodeArtifact(store, prepared.codeRelease)).authoring, 'blocks-v3');
  publisher.close();
});

test('a release without site.yaml has no default', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  await publisher.init({ requestedBy: 'test' });
  const { sr } = await live(store);
  assert.equal(await readCodeAuthoring(store, sr.code_release), null);
  assert.equal((await verifyCodeArtifact(store, sr.code_release)).authoring, null);
  publisher.close();
});

function statusOf(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
}

test('site.yaml is not served, like access.yaml', async (t) => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, SITE_FILE), 'version: 1\n');
  commitSite(ws);
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  const { sr } = await live(store);
  const server = await startOrigin({ port: 0, store, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  assert.equal(await statusOf(port, `/code/${sr.code_release}/styles/styles.css`), 200);
  assert.equal(await statusOf(port, `/code/${sr.code_release}/site.yaml`), 404);
});
