// Files of the media catalog that pages link, in `foliwake dev` (src/server/dev-linked.ts,
// docs/contracts/media-catalog.md §6.2): what a player's requests get the first time and from the cache, one fetch for
// all who ask, how many come at once, who may be sent what, and what is said when a file cannot be had.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';

import { OriginalUnavailable } from '../../dist/catalog/index.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { assertPolicy } from '../helpers/download-site.js';
import { MOVING_SQUARE } from '../helpers/video.js';
import { addressOf, itemOf, linkedFolder, recording, sha256Of } from './linked-site.js';

const T = { timeout: 60_000 };
const MIB = 1024 * 1024;

let folder;
before(async () => {
  folder = await linkedFolder();
});
after(() => folder?.close());
afterEach(async () => {
  mock.timers.reset();
  await folder.stop();
});

let made = 0;
/** A recording of four pieces that no other test has. */
const newRecording = (name = 'voice/intro') => itemOf(name, 'mp3', recording(500 + (made += 1)));

const rangeOf = (range) => ({ headers: { Range: range } });
const bodyOf = async (response) => Buffer.from(await response.arrayBuffer());
const headersOf = ({ headers }, names) => Object.fromEntries(names.map((name) => [name, headers.get(name)]));

/** A server of one page that links `items`, loaded once, as a browser that then asks for its files. */
async function opened(items, more = {}, options = {}) {
  const state = { items, reads: [], ...more };
  await folder.write(items.map(({ path: name }) => name));
  const dev = await folder.start(state, options);
  assert.equal((await dev.get('/a')).status, 200);
  return { ...dev, state };
}

const waitFor = async (isSo) => {
  for (let i = 0; i < 400 && !(await isSo()); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(await isSo(), 'it did not happen');
};

const cachedAt = ({ version: { sha256 } }) => path.join(folder.cache, sha256.slice(0, 2), sha256);
const isCached = (item) =>
  stat(cachedAt(item)).then(
    () => true,
    () => false,
  );
/** What the cache holds of the file of `item`, unfinished or not: other files may lie in the same folder of it. */
async function besideCached(item) {
  const names = await readdir(path.dirname(cachedAt(item))).catch(() => []);
  return names.filter((name) => name.includes(item.version.sha256));
}

test('a video: its link, and its parts as an origin sends them', T, async () => {
  const item = itemOf('films/turn', 'mp4', MOVING_SQUARE);
  const { get } = await opened([item]);
  const link = `href="${addressOf(item)}" type="video/mp4" data-file="video" data-file-name="turn.mp4"`;
  assert.ok((await (await get('/a')).text()).includes(link));
  const part = await get(addressOf(item), rangeOf('bytes=100-199'));
  assert.equal(part.status, 206);
  assert.deepEqual(headersOf(part, ['content-type', 'accept-ranges', 'content-disposition']), {
    'content-type': 'video/mp4',
    'accept-ranges': 'bytes',
    'content-disposition': null,
  });
  assert.ok((await bodyOf(part)).equals(MOVING_SQUARE.subarray(100, 200)));
});

test('a player: the page has no warning, ranges the first time and from the cache, one fetch', T, async () => {
  const item = newRecording();
  const { get, state } = await opened([item]);
  const html = await (await get('/a')).text();
  assert.match(html, new RegExp(`href="${addressOf(item)}" type="audio/mpeg" data-file="audio"`));
  assert.match(await (await get('/_dev/diagnostics')).text(), /0 diagnostic\(s\)/);
  assert.deepEqual(state.reads, [], 'a page fetches no file');

  const size = item.sent.length;
  const told = { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', etag: `"${item.version.sha256}"` };
  for (const when of ['the first time', 'from the cache']) {
    const first = await get(addressOf(item), rangeOf('bytes=0-'));
    assert.equal(first.status, 206, when);
    assert.deepEqual(headersOf(first, Object.keys(told)), told);
    assert.equal(first.headers.get('content-range'), `bytes 0-${size - 1}/${size}`);
    assert.ok((await bodyOf(first)).equals(item.sent));
    const later = await get(addressOf(item), rangeOf('bytes=100000-100099'));
    assert.equal(later.status, 206);
    assert.equal(later.headers.get('content-length'), '100');
    assert.ok((await bodyOf(later)).equals(item.sent.subarray(100_000, 100_100)));
    const whole = await get(addressOf(item));
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-length'), String(size));
    assert.ok((await bodyOf(whole)).equals(item.sent));
  }
  assert.equal((await get(addressOf(item), rangeOf(`bytes=${size}-`))).status, 416);
  assert.equal((await get(addressOf(item), rangeOf('Bytes=0-9'))).status, 206, 'the unit has no case');
  assert.equal((await get(addressOf(item), rangeOf(`bytes=${'9'.repeat(30)}-`))).status, 416);
  const head = await get(addressOf(item), { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-length')], [200, String(size)]);
  const held = await get(addressOf(item), { headers: { 'If-None-Match': told.etag } });
  assert.equal(held.status, 304);
  assert.deepEqual(state.reads, ['voice/intro']);
});

test('another run of dev, or a file that `asset fetch` brought: nothing is fetched', T, async () => {
  const item = newRecording();
  await mkdir(path.dirname(cachedAt(item)), { recursive: true });
  await writeFile(cachedAt(item), item.sent);
  const { get, state } = await opened([item]);
  assert.ok((await bodyOf(await get(addressOf(item)))).equals(item.sent));
  assert.deepEqual(state.reads, []);
});

test('a damaged file of the cache is not sent: it is fetched again', T, async () => {
  const item = newRecording();
  await mkdir(path.dirname(cachedAt(item)), { recursive: true });
  await writeFile(cachedAt(item), Buffer.alloc(item.sent.length));
  const { get, state } = await opened([item]);
  assert.ok((await bodyOf(await get(addressOf(item)))).equals(item.sent));
  await writeFile(cachedAt(item), Buffer.alloc(item.sent.length, 1));
  await utimes(cachedAt(item), 1, 1);
  assert.ok((await bodyOf(await get(addressOf(item)))).equals(item.sent));
  assert.deepEqual(state.reads, ['voice/intro', 'voice/intro']);
});

/** A state whose fetch stops after its first piece until `release`. */
function heldState() {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const held = (signal) =>
    new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      void released.then(resolve);
    });
  return { release, held };
}

test('several requests while the file comes share one fetch, and one that leaves harms nobody', T, async () => {
  const item = newRecording();
  const { release, held } = heldState();
  const { get, state } = await opened([item], { held });
  const leaving = new AbortController();
  const left = get(addressOf(item), { ...rangeOf('bytes=0-'), signal: leaving.signal });
  await waitFor(() => state.reads.length === 1);
  const others = ['bytes=0-', 'bytes=5-9', 'bytes=100000-'].map((range) => get(addressOf(item), rangeOf(range)));
  leaving.abort();
  await assert.rejects(left);
  assert.equal(await isCached(item), false, 'no part of it has the name of the file');
  release();
  const answers = await Promise.all(others);
  assert.deepEqual(
    answers.map(({ status }) => status),
    [206, 206, 206],
  );
  assert.ok((await bodyOf(answers[1])).equals(item.sent.subarray(5, 10)));
  assert.deepEqual(state.reads, ['voice/intro']);
});

/** What changes while a request waits for the fetch → what the waiting request gets. */
const MEANWHILE = {
  nothing: [async () => {}, 206],
  'another sign-in that may read it': [async (state) => (state.signIn = 'other'), 206],
  'another sign-in that may not': [async (state) => Object.assign(state, { signIn: 'other', items: [] }), 404],
  'nobody is signed in': [async (state) => (state.unasked = true), 404],
  'the page links it no more': [
    async (state, get) => {
      await folder.write([]);
      assert.equal((await get('/a')).status, 200);
    },
    404,
  ],
};
for (const keepSite of [true, false]) {
  for (const [name, [happens, status]] of Object.entries(MEANWHILE)) {
    test(`${name} while the file comes, the site ${keepSite ? 'kept' : 'not kept'}: ${status}`, T, async () => {
      const item = newRecording();
      const { release, held } = heldState();
      const { get, state } = await opened([item], { held }, { keepSite });
      const waiting = get(addressOf(item), rangeOf('bytes=0-9'));
      await waitFor(() => state.reads.length === 1);
      await happens(state, get);
      release();
      const answer = await waiting;
      assert.equal(answer.status, status);
      assert.equal((await bodyOf(answer)).equals(item.sent.subarray(0, 10)), status === 206);
    });
  }
}

test('a file that is replaced again and again: what is sent is always what was compared', T, async () => {
  const item = newRecording();
  const { get } = await opened([item]);
  assert.equal((await get(addressOf(item))).status, 200);
  const other = Buffer.alloc(item.sent.length, 1);
  let isOver = false;
  const replacing = (async () => {
    for (let n = 0; !isOver; n += 1) {
      const temporary = path.join(folder.cwd, 'replacement');
      await writeFile(temporary, n % 2 === 0 ? other : item.sent);
      await rename(temporary, cachedAt(item));
    }
  })();
  const seen = new Set();
  for (let n = 0; n < 300; n += 1) {
    const answer = await get(addressOf(item), rangeOf('bytes=1000-1999')).catch(() => null);
    const body = await answer?.arrayBuffer().catch(() => null);
    seen.add(answer?.status);
    if (answer?.status === 206 && body) assert.ok(Buffer.from(body).equals(item.sent.subarray(1000, 2000)), `${n}`);
  }
  isOver = true;
  await replacing;
  assert.ok(seen.has(206));
});

test('a few files at once for the whole server; one that nobody waits for leaves the queue', T, async () => {
  const items = Array.from({ length: 9 }, (_, n) => newRecording(`voice/part-${n}`));
  const { release, held } = heldState();
  const { origin, get, state } = await opened(items, { held });
  const requests = items.slice(0, 6).map((item) => http.get(`${origin}${addressOf(item)}`).on('error', () => {}));
  await waitFor(() => state.reads.length === 4);
  const later = get(addressOf(items[6]));
  await new Promise((resolve) => setTimeout(resolve, 100)); // time for more of them to begin, if they would
  assert.equal(state.reads.length, 4);
  const queued = items.slice(0, 6).filter(({ path: name }) => !state.reads.includes(name));
  for (const request of requests) request.destroy();
  await new Promise((resolve) => setTimeout(resolve, 100)); // time for the server to see that they left
  release();
  assert.equal((await later).status, 200);
  assert.deepEqual(state.reads.slice(4), [items[6].path], 'the two that waited were never fetched');
  assert.equal((await get(addressOf(queued[0]))).status, 200, 'asked for again, it is fetched');
});

test('another sign-in that may read it, while a file waits for its turn: every file is sent', T, async () => {
  const items = Array.from({ length: 6 }, (_, n) => newRecording(`voice/turn-${n}`));
  const { release, held } = heldState();
  const { get, state, log } = await opened(items, { held }, { keepSite: true });
  const before = log.length;
  const waiting = items.map((item) => get(addressOf(item)));
  await waitFor(() => state.reads.length === 4);
  await new Promise((resolve) => setTimeout(resolve, 100)); // time for the others to join the queue
  state.signIn = 'other';
  release();
  const statuses = (await Promise.all(waiting)).map(({ status }) => status);
  assert.deepEqual(statuses, Array(6).fill(200));
  assert.equal(log.length, before);
});

test('a refusal of the sign-in of before says nothing of the others', T, async () => {
  const [stale, good] = [newRecording('voice/stale'), newRecording('voice/good')];
  let refuse;
  const opening = () => new Promise((_, reject) => (refuse = () => reject(new Error('it answered 401 for a file'))));
  const { get, state } = await opened([stale, good], { opening }, { keepSite: true });
  const waiting = get(addressOf(stale));
  await waitFor(() => refuse !== undefined);
  Object.assign(state, { signIn: 'other', opening: undefined });
  assert.equal((await get('/a')).status, 200);
  refuse();
  assert.equal((await waiting).status, 502);
  assert.equal((await get(addressOf(good))).status, 200);
  assert.equal((await get(addressOf(stale))).status, 200);
});

test('files that a storage holds whole count in the memory budget of downloads', T, async () => {
  const [first, second] = [newRecording('voice/one'), newRecording('voice/two')];
  const { release, held } = heldState();
  const { get, state } = await opened([first, second], { held, inMemory: 100 * MIB });
  const running = get(addressOf(first));
  await waitFor(() => state.reads.length === 1);
  const refused = await get(addressOf(second));
  assert.equal(refused.status, 502);
  assert.match(await refused.text(), /as many files as it can/);
  assert.deepEqual(state.reads, ['voice/one']);
  release();
  assert.equal((await running).status, 200);
  assert.equal((await get(addressOf(second))).status, 200);
});

test('a file whose only reader left is kept for the next one', T, async () => {
  const item = newRecording();
  const { release, held } = heldState();
  const { origin, get, state } = await opened([item], { held });
  const request = http.get(`${origin}${addressOf(item)}`).on('error', () => {});
  await waitFor(() => state.reads.length === 1);
  request.destroy();
  release();
  await waitFor(() => isCached(item));
  assert.equal((await get(addressOf(item))).status, 200);
  assert.deepEqual(state.reads, ['voice/intro']);
});

test('stopping dev right after the only reader left: nothing of the file is left when it has stopped', T, async () => {
  const item = newRecording();
  const { origin, state } = await opened([item], { held: heldState().held });
  const request = http.get(`${origin}${addressOf(item)}`).on('error', () => {});
  await waitFor(async () => state.reads.length === 1 && (await besideCached(item)).length === 1);
  request.destroy();
  await folder.stop();
  assert.deepEqual(await besideCached(item), []);
});

test('stopping dev ends the fetch at once and leaves nothing of the file', T, async () => {
  const item = newRecording();
  const { get, state, log } = await opened([item], { held: heldState().held });
  const waiting = get(addressOf(item)).then(
    ({ status }) => status,
    () => 'closed',
  );
  await waitFor(async () => state.reads.length === 1 && (await besideCached(item)).length === 1);
  const before = log.length;
  await folder.stop();
  assert.notEqual(await waiting, 200);
  assert.deepEqual(await besideCached(item), []);
  assert.equal(log.length, before, 'a stop is no problem to tell of');
});

const FORMATS = {
  csv: ['csv', Buffer.from('a,b\n1,2\n'), 'text/csv; charset=utf-8', false],
  geojson: ['geojson', Buffer.from('{"type":"FeatureCollection","features":[]}'), 'application/geo+json', false],
  'small indexed file': ['fwix', Buffer.from('FWIX small'), 'application/vnd.foliwake.fwix', true],
};
for (const [name, [ext, bytes, type, ranges]] of Object.entries(FORMATS)) {
  test(`${name}: the headers of its kind`, T, async () => {
    const item = itemOf('data/one', ext, bytes);
    const { get } = await opened([item]);
    const answer = await get(addressOf(item), rangeOf('bytes=0-1'));
    assert.equal(answer.status, ranges ? 206 : 200);
    assert.equal(answer.headers.get('content-type'), type);
    assert.equal(answer.headers.get('accept-ranges'), ranges ? 'bytes' : null);
    assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
  });
}

test('an indexed file over 8 MiB: in parts only, and a whole GET fetches nothing', T, async () => {
  const item = itemOf('data/large', 'fwix', Buffer.alloc(8 * MIB + 1, 7));
  const { get, state } = await opened([item]);
  assert.equal((await get(addressOf(item))).status, 403);
  assert.deepEqual(state.reads, []);
  const part = await get(addressOf(item), rangeOf('bytes=10-19'));
  assert.deepEqual([part.status, (await bodyOf(part)).length], [206, 10]);
});

test('a file that is only downloaded: one policy for every answer, and its name in the link', T, async () => {
  const html = Buffer.from('<!doctype html><script>document.title = "opened"</script>');
  const item = itemOf('manuals/engine', 'fwdl', html, { original: 'html' });
  const { get } = await opened([item]);
  assert.match(await (await get('/a')).text(), /data-file="file"[^>]* download="engine\.html"/);
  const asked = [
    [{}, 200],
    [{ method: 'HEAD' }, 200],
    [rangeOf('bytes=2-5'), 206],
    [rangeOf('bytes=9999-'), 416],
    [{ headers: { 'If-None-Match': `"${item.version.sha256}"` } }, 304],
  ];
  for (const [init, status] of asked) {
    const answer = await get(addressOf(item), init);
    assert.equal(answer.status, status);
    assertPolicy({ headers: Object.fromEntries(answer.headers) }, String(status));
  }
});

test('a stored format this engine does not know is only downloaded', T, async () => {
  const item = itemOf('odd/one', 'htm', Buffer.from('<script>1</script>'), { kind: 'file' });
  const { get } = await opened([item]);
  const answer = await get(addressOf(item));
  assert.equal(answer.status, 200);
  assertPolicy({ headers: Object.fromEntries(answer.headers) }, 'htm');
});

test('over 200 MB: fetched by nobody but the author, and sent once it is here', T, async () => {
  const bytes = Buffer.from('it stands for a large file');
  const large = itemOf('video/tour', 'fwdl', bytes, { bytes: 200_000_001, original: 'mp4' });
  const { get, state, log } = await opened([large]);
  const before = log.length;
  for (const init of [{}, rangeOf('bytes=0-'), {}]) {
    const answer = await get(addressOf(large), init);
    assert.equal(answer.status, 503);
    assert.match(await answer.text(), /asset:video\/tour \(201 MB\).*foliwake asset fetch --item video\/tour/);
  }
  assert.deepEqual(state.reads, []);
  assert.equal(log.length, before + 1, 'said once');
  assert.match(log.at(-1), /\[foliwake\] asset:video\/tour .*foliwake asset fetch --item video\/tour/);
  assert.equal((await get('/a')).status, 200);
});

const other = Buffer.alloc(300_000, 3);
/** What goes wrong → the state, what is said, and what the same address gets once it is mended, before a page load. */
const PROBLEMS = {
  'the file is gone': [{ fails: new OriginalUnavailable('missing') }, /no longer holds its file/, 200],
  'the server is busy': [{ fails: new OriginalUnavailable('busy') }, /as many files as it can/, 200],
  'the answer is cut off': [
    { cutAfter: 2, cutWith: new OriginalUnavailable('cut') },
    /ended before the file was complete/,
    200,
  ],
  'the file is shorter': [{ sends: other.subarray(0, 1000) }, /nothing was kept/, 200],
  'the file is longer': [{ sends: other }, /holds other bytes/, 200],
  'the server refuses': [{ fails: new Error('it answered 403 for a file') }, /it answered 403 for a file/, 404],
  'no server': [{ fails: new Error('no route to host') }, /no route to host/, 404],
};
for (const [name, [wrong, says, next]] of Object.entries(PROBLEMS)) {
  test(`${name}: 502 and one line in the terminal; dev goes on`, T, async () => {
    const item = newRecording();
    const { sent } = item;
    const { sends = sent, ...more } = wrong;
    item.sent = sends;
    const { get, state, log } = await opened([item], more, { keepSite: true });
    const before = log.length;
    const answer = await get(addressOf(item), rangeOf('bytes=0-'));
    assert.equal(answer.status, 502);
    assert.equal(answer.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(await answer.text(), says);
    await get(addressOf(item));
    assert.equal(log.length, before + 1);
    assert.match(log.at(-1), says);
    assert.match(log.at(-1), /asset:voice\/intro cannot be sent/);
    assert.deepEqual(await besideCached(item), []);

    item.sent = sent;
    Object.assign(state, { fails: undefined, cutAfter: undefined });
    assert.equal((await get(addressOf(item))).status, next);
    assert.equal((await get('/a')).status, 200);
    assert.equal((await get(addressOf(item))).status, 200);
  });
}

/** What is answered now, after the file was sent and is in the cache. */
const ANSWERS = {
  'signed out since': [{ unasked: true }, /not signed in/],
  'the server refuses the names': [{ names: new Error('ROLE_FORBIDS') }, /ROLE_FORBIDS/],
  'the item is gone': [{ items: [] }, /CONTENT_ASSET_UNKNOWN/],
};
for (const [index, [name, [answer, says]]] of Object.entries(ANSWERS).entries()) {
  test(`${name}: the file of the cache is not sent, and the terminal says why`, T, async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
    const item = newRecording();
    const { get, state, log } = await opened([item], {}, { keepSite: index % 2 === 0 });
    assert.equal((await get(addressOf(item))).status, 200);
    Object.assign(state, answer);
    mock.timers.tick(31_000);
    assert.equal((await get(addressOf(item))).status, 404);
    assert.match(log.at(-1), says);
    assert.deepEqual(state.reads, ['voice/intro']);
  });
}

test('another sign-in: the names are asked again before the file of the cache is sent', T, async () => {
  const item = newRecording();
  const { get, state } = await opened([item], {}, { keepSite: true });
  assert.equal((await get(addressOf(item))).status, 200);
  Object.assign(state, { signIn: 'other', items: [] });
  assert.equal((await get(addressOf(item))).status, 404);
});

test('a file that no page links is not sent, in the cache or not', T, async () => {
  const [linked, unlinked] = [newRecording(), newRecording('voice/other')];
  await mkdir(path.dirname(cachedAt(unlinked)), { recursive: true });
  await writeFile(cachedAt(unlinked), unlinked.sent);
  const { get } = await opened([linked], {}, { keepSite: true });
  assert.equal((await get(addressOf(unlinked))).status, 404);
  assert.equal((await get(addressOf(linked).replace('.mp3', '.csv'))).status, 404);
  assert.equal((await get(addressOf(linked))).status, 200);
  await folder.write([]);
  assert.equal((await get('/a')).status, 200);
  assert.equal((await get(addressOf(linked))).status, 404, 'the page links it no more');
});

test('a data file of the content folder stays what it was beside a linked one', T, async () => {
  const item = newRecording();
  await writeFile(path.join(folder.cwd, 'content/own.mp3'), recording(3));
  const data = { allow: ['.mp3'], maxReleaseBytes: 1e9 };
  const { get, state } = await opened([item], {}, { data });
  assert.ok(
    (await bodyOf(await get('/media/own.mp3'))).equals(await readFile(path.join(folder.cwd, 'content/own.mp3'))),
  );
  assert.deepEqual(state.reads, []);
  assert.equal((await get(addressOf(item))).status, 200);
});

describe('a data file of the folder that is called what a catalog file is', T, () => {
  const DATA = { allow: ['.mp3'], maxReleaseBytes: 1e9 };
  const own = recording(7);
  let item;
  let local;
  beforeEach(() => {
    item = newRecording();
    local = path.join(folder.cwd, 'content', `${item.version.sha256}.mp3`);
  });
  afterEach(async () => {
    await rm(local, { force: true });
    await rm(`${local}.ptr`, { force: true });
  });

  /** A page that links both: what each link says besides its address and name, and what its address gives. */
  async function bothLinks() {
    await folder.writeBody(`[own](./${path.basename(local)})\n\n[item](asset:voice/intro)`);
    const { get } = await folder.start({ items: [item], reads: [] }, { data: DATA });
    const html = await (await get('/a')).text();
    const links = [
      ...html.matchAll(/<a href="([^"]+)" (type="audio\/mpeg" data-file="audio") data-file-name="([^"]+)"/g),
    ];
    assert.equal(links.length, 2, html);
    const answers = [];
    for (const [, href] of links) {
      const answer = await get(href, rangeOf('bytes=0-'));
      answers.push({ href, status: answer.status, bytes: await bodyOf(answer) });
    }
    return { answers, names: links.map(([, , , name]) => name) };
  }

  test('a page links both: two addresses, and each gives its own file', async () => {
    await writeFile(local, own);
    const { answers, names } = await bothLinks();
    assert.deepEqual(names, [path.basename(local), 'intro.mp3']);
    assert.notEqual(answers[0].href, answers[1].href);
    assert.deepEqual(
      answers.map(({ status }) => status),
      [206, 206],
    );
    assert.ok(answers[0].bytes.equals(own));
    assert.ok(answers[1].bytes.equals(item.sent));
  });

  test('the local one is refused by its pointer: its link gives nothing, not the file of the catalog', async () => {
    const pointer = { sha256: sha256Of(own), bytes: own.length, type: 'audio/mpeg' };
    await writeFile(`${local}.ptr`, pointerBytes(pointer));
    const { answers } = await bothLinks();
    assert.equal(answers[0].status, 404);
    assert.ok(answers[1].bytes.equals(item.sent));
  });

  test('the address a file is published at is none of the catalog here', async () => {
    const { get } = await opened([item], {}, { data: DATA });
    assert.equal((await get(`/media/${path.basename(local)}`)).status, 404);
    assert.equal((await get(addressOf(item))).status, 200);
    assert.equal((await get('/media/.asset/other.mp3')).status, 404);
  });
});
