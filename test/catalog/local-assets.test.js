// `asset:` references of a working folder (src/catalog/local, docs/contracts/media-catalog.md §6.2): one table of what a
// linked, an unlinked and an offline folder see, for `page check` and `foliwake dev` alike.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { LocalAssets } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { page } from './asset-site.js';

const ID = `as_${'1'.repeat(20)}`;
const facts = (n = 1, alt = 'An arm.') => ({
  ...{ id: ID, path: 'signs/arm', n, alt, size: { width: 10, height: 10 } },
  version: { sha256: String(n).repeat(64), ext: 'png', kind: 'image', bytes: 5, class: 'private' },
});

let root;
let folder;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-local-assets-'));
});
after(() => rm(root, { recursive: true, force: true }));
beforeEach(async (t) => {
  folder = path.join(root, t.name.replace(/\W+/g, '-').slice(0, 60));
  await mkdir(path.join(folder, 'content'), { recursive: true });
});

/** A server with one item at `signs/arm`; `down`: why it does not answer; `unasked`: nobody is asked now. */
const sourceOf = (state) => async () => {
  if (state.unasked) return { kind: 'unasked', why: 'This computer is not signed in.', fix: 'Sign in.' };
  return { kind: 'server', server: serverOf(state) };
};
const serverOf = (state) => ({
  title: 'https://cms.test',
  signIn: state.signIn ?? '',
  firstRequest: (names) => names.slice(0, state.most ?? names.length),
  async resolve(names) {
    state.asked = [...(state.asked ?? []), names];
    state.during?.();
    if (state.down) throw new Error(state.down);
    const item = (name) => (name === 'signs/arm' ? state.item : null);
    return { names: names.map((name) => ({ name, item: item(name), near: ['signs/arm'] })), maxBytes: 100 };
  },
  original: async () => Buffer.alloc(5),
});
const linked = (state, more) => new LocalAssets({ source: sourceOf(state), ...more });

const contentRoot = () => path.join(folder, 'content');
async function built(body, assets) {
  await writeFile(path.join(contentRoot(), 'a.md'), page('a', body));
  const site = await buildSite({ cwd: folder, contentRoot: contentRoot(), assets });
  const [result] = site.pages;
  const { diagnostics, body: html, assets: took } = result;
  return { diagnostics, codes: diagnostics.map(({ code }) => code), body: html, assets: took };
}

test('names are checked, and the item gives its alt text', async () => {
  const good = await built('![](asset:signs/arm)', linked({ item: facts() }));
  assert.deepEqual(good.codes, []);
  assert.match(good.body, /alt="An arm\."/);
});

test('an unknown name is an error with the nearest names, a picture over the limit one as at a sync', async () => {
  const wrong = await built('![x](asset:signs/arn)', linked({ item: facts() }));
  assert.deepEqual(wrong.codes, ['CONTENT_ASSET_UNKNOWN']);
  assert.match(wrong.diagnostics[0].fix, /asset:signs\/arm/);
  const large = facts();
  large.version.bytes = 101;
  const over = await built(TWO, linked({ item: large }));
  assert.deepEqual(over.codes, Array(2).fill('CONTENT_ASSET_TOO_LARGE'));
});

test('the name of an item in the trash is an error of its own, with an answer', async () => {
  const thrown = { ...facts(), isTrashed: true };
  const page = await built('![x](asset:signs/arm)', linked({ item: thrown }));
  assert.deepEqual(page.codes, ['CONTENT_ASSET_TRASHED']);
  assert.match(page.diagnostics[0].fix, /foliwake asset restore signs\/arm/);
});

const TWO = '![x](asset:signs/arm)\n\n![y](asset:signs/arm)';
const NO_ANSWER = { 'not signed in': { unasked: true }, 'no answer': { down: 'no route to host' } };
for (const [name, state] of Object.entries(NO_ANSWER)) {
  test(`${name}: one warning a page; a name of no form is still an error`, async () => {
    const lost = { item: facts(), ...state };
    assert.deepEqual((await built(TWO, linked(lost))).codes, ['CONTENT_ASSET_UNCHECKED']);
    assert.deepEqual((await built('![x](asset:Signs/ARM)', linked(lost))).codes, ['CONTENT_ASSET_INVALID']);
  });
}

const SEVERAL = '![x](asset:signs/arm) ![y](asset:signs/leg)';
/** What happens while two requests, sent together, are answered; and what the page says. */
const MEANWHILE = {
  nothing: [() => {}, /asset:signs\/leg/],
  'the person signs out': [(state) => (state.unasked = true), /not signed in/],
  'another sign-in': [(state) => (state.signIn = 'other'), /sign-in changed/],
  'the connection breaks': [(state) => (state.down = 'timed out'), /timed out/],
  '30 seconds pass': [(state) => (state.clock = 30_000), /too long/],
};
for (const [name, [happens, says]] of Object.entries(MEANWHILE)) {
  test(`a question of two requests, meanwhile ${name}`, async () => {
    const state = { item: facts(), most: 1, clock: 0 };
    state.during = () => happens(state);
    const { diagnostics } = await built(SEVERAL, linked(state, { now: () => state.clock }));
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0].message, says);
    assert.equal(state.asked.length, 2);
  });
}

test('requests go out six at a time, and nothing is asked for twice', async () => {
  const state = { item: facts() };
  const source = async () => {
    const server = serverOf({ ...state, most: 1 });
    return { kind: 'server', server: { ...server, resolve: (names) => atOnce(() => server.resolve(names)) } };
  };
  const asked = [];
  let waiting = 0;
  let most = 0;
  async function atOnce(answer) {
    most = Math.max(most, (waiting += 1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    waiting -= 1;
    const told = await answer();
    asked.push(...told.names.map(({ name }) => name));
    return told;
  }
  const names = Array.from({ length: 14 }, (_, n) => `of/n${n}`);
  const { codes } = await built(names.map((name) => `![x](asset:${name})`).join(' '), new LocalAssets({ source }));
  assert.deepEqual(codes, Array(14).fill('CONTENT_ASSET_UNKNOWN'));
  assert.equal(most, 6);
  assert.deepEqual(asked.sort(), names.sort());
});

test('the names of all pages are asked for together, and only those of pages', async () => {
  const state = { item: facts() };
  const root = contentRoot();
  await writeFile(path.join(root, '.draft.md'), page('draft', '![x](asset:hidden/draft)'));
  await writeFile(path.join(folder, 'elsewhere.md'), page('elsewhere', '![x](asset:other/project)'));
  await symlink(path.join(folder, 'elsewhere.md'), path.join(root, 'link.md'));
  const others = Array.from({ length: 40 }, (_, n) => `p${n}`);
  for (const id of others) await writeFile(path.join(root, `${id}.md`), page(id, `![x](asset:of/${id})`));
  const literal = '`asset:in/code` and\n\n```\n![x](asset:in/fence)\n```';
  await built(`![x](asset:signs/arm) ![y](asset&#58;signs/leg)\n\n${literal}`, linked(state));
  assert.deepEqual(state.asked, [[...others.map((id) => `of/${id}`), 'signs/arm', 'signs/leg'].sort()]);
});

const recording = {
  ...{ id: ID, path: 'signs/arm', n: 1, alt: null, size: null },
  version: { sha256: '1'.repeat(64), ext: 'mp3', kind: 'audio', bytes: 5000, class: 'media' },
};
const LINKS = '[a](asset:signs/arm)\n\n[b](asset:signs/arm)';

test('a linked file is checked by `page check` and `foliwake dev` alike; dev knows which pages link', async () => {
  const checked = await built(LINKS, linked({ item: recording }));
  assert.deepEqual(checked.codes, []);
  const pictures = { describe: async () => assert.fail('no picture'), placeholder: () => ({ ok: true }) };
  const assets = linked({ item: recording }, { pictures });
  const shown = await built(LINKS, assets);
  assert.deepEqual(shown.codes, []);
  assert.equal(shown.body, checked.body);
  assert.match(checked.body, new RegExp(`href="/media/${'1'.repeat(64)}\\.mp3"`), 'the address it is published at');
  const linkAddress = ({ sha256, ext }) => `/here/${sha256}.${ext}`;
  const led = await built(LINKS, linked({ item: recording }, { pictures, linkAddress }));
  assert.equal(led.body, checked.body.replaceAll('/media/', '/here/'), 'nothing else of a link differs in dev');
  assert.match(shown.body, /data-file-name="arm\.mp3"/);
  const pageOf = (body) => ({ body, source: 'a.md', assets: shown.assets });
  assert.deepEqual(assets.shownBy([pageOf('')]), [], 'no picture to send');
  const linkedNow = assets.linkedBy([pageOf('')]).map(({ name, version }) => [name, version.sha256]);
  assert.deepEqual(linkedNow, [['signs/arm', '1'.repeat(64)]]);
  assert.deepEqual(assets.linkedBy([pageOf(null)]), [], 'a page in error links nothing');
});

test('a link to a picture is an error, and one nobody could be asked about leads nowhere', async () => {
  assert.deepEqual((await built(LINKS, linked({ item: facts() }))).codes, Array(2).fill('CONTENT_ASSET_KIND'));
  const offline = await built(LINKS, linked({ unasked: true }));
  assert.deepEqual(offline.codes, ['CONTENT_ASSET_UNCHECKED']);
  assert.match(offline.body, /<a href="#">a<\/a>/);
  assert.doesNotMatch((await built('[a](asset:signs/arn)', linked({ item: recording }))).diagnostics[0].fix, /asset:/);
});
