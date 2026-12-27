// The one way to a file below the drafts folder (src/catalog/local/draft-path.ts, docs/contracts/media-catalog.md §6.3):
// whatever stands in the place of a draft or above it, the listing, the first reading, a later reading and the observer
// of a kept site go by the same rule. Each case replaces something after a first good look, as an author or a tool may.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, open, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { draftsFolderOf, localDrafts, observeDrafts } from '../../dist/catalog/index.js';
import { readBelow } from '../../dist/catalog/local/draft-path.js';
import { DRAFTS, draft, png } from './draft-site.js';

const T = { timeout: 30_000 };
const usual = (codeRoot) => draftsFolderOf({ codeRoot });
const NAME = 'signs/arm';
const FILE = `${DRAFTS}/${NAME}.png`;

let root;
let mine;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-draft-path-'));
  mine = await png(40, 3);
});
after(() => rm(root, { recursive: true, force: true }));

/** Moves what is at `at` out of the project and leaves a link to it. */
const linked = (at) => async (folder) => {
  const outside = `${folder}-outside`;
  await rename(path.join(folder, at), outside);
  await symlink(outside, path.join(folder, at));
};
const replaced = (put) => async (folder) => {
  await rm(path.join(folder, FILE));
  await put(path.join(folder, FILE));
};

/** What is done; what the reader then says of the name, null: that there is no draft; why a reading is refused. */
const CASES = {
  'the state folder is a link': [linked('.foliwake'), /link/, 'link'],
  'the drafts folder is a link': [linked(DRAFTS), /link/, 'link'],
  'a folder of drafts is a link': [linked(`${DRAFTS}/signs`), /link/, 'link'],
  'the file is a link': [linked(FILE), /link/, 'link'],
  'the drafts folder is a link to nothing': [
    async (folder) => {
      await rm(path.join(folder, DRAFTS), { recursive: true });
      await symlink('nowhere', path.join(folder, DRAFTS));
    },
    ...[/link/, 'link'],
  ],
  'a pipe': [replaced(async (at) => execFileSync('mkfifo', [at])), /no regular file/, 'no-file'],
  'a huge file': [(folder) => truncate(path.join(folder, FILE), 3 * 1024 ** 3), /too large/, 'too-large'],
  'other bytes': [replaced((at) => writeFile(at, 'other')), /not a PNG/, null],
  'the file is gone': [(folder) => rm(path.join(folder, FILE)), null, 'gone'],
};
for (const [index, [name, [change, says, why]]] of Object.entries(CASES).entries()) {
  test(`${name}: the listing, both readings and the observer agree`, T, async () => {
    const folder = path.join(root, `${index}`);
    await draft(folder, `${NAME}.png`, mine);
    const drafts = localDrafts(usual(folder));
    const good = (await drafts.read([NAME])).get(NAME);
    assert.equal(good.kind, 'picture');
    const seen = observeDrafts(usual(folder)).files;

    await change(folder);
    await assert.rejects(good.read(), 'a later reading for a browser');
    if (why !== null) {
      await assert.rejects(readBelow(usual(folder), FILE, mine.length), (error) => error.why === why);
    }
    const now = (await drafts.read([NAME])).get(NAME) ?? null;
    if (says === null) assert.equal(now, null);
    else assert.match(`${now.kind}: ${now.message}`, new RegExp(`^bad: .*${says.source}`));
    assert.notDeepEqual([...observeDrafts(usual(folder)).files], [...seen], 'a kept site sees it');
  });
}

test('a linked state folder without drafts claims nothing', T, async () => {
  const folder = path.join(root, 'shared-state');
  await mkdir(folder);
  await mkdir(`${folder}-state`);
  await symlink(`${folder}-state`, path.join(folder, '.foliwake'));
  assert.equal((await localDrafts(usual(folder)).read([NAME])).size, 0);
  assert.equal(observeDrafts(usual(folder)).files.size, 0);
});

test('a file that grows while it is read is not read on', T, async (t) => {
  const folder = path.join(root, 'grows');
  const at = await draft(folder, `${NAME}.png`, mine);
  const probe = await open(at);
  const handles = Object.getPrototypeOf(probe);
  await probe.close();
  const plain = handles.read;
  let read = 0;
  t.mock.method(handles, 'read', async function grown(...args) {
    if (read === 0) await truncate(at, 100 * 1024 * 1024);
    const answer = await plain.apply(this, args);
    read += answer.bytesRead;
    return answer;
  });
  await assert.rejects(readBelow(usual(folder), FILE, 64 * 1024 * 1024), ({ why }) => why === 'changed');
  assert.ok(read <= mine.length + 1, `${read} bytes read`);
});
