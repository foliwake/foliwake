// A working folder whose page links files of the media catalog, and the server that has them, for the tests of
// `foliwake dev` (dev-linked-files.test.js) and of a player in a browser (dev-linked-player-browser.test.js).
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createDevServer } from '../../dist/server/server.js';
import { page } from '../catalog/asset-site.js';

const KINDS = { mp3: 'audio', csv: 'text', geojson: 'geojson', fwix: 'indexed', mp4: 'video', fwdl: 'file' };

export const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** An MP3 of `frames` silent frames (MPEG 1 layer 3, 128 kbit/s, 44.1 kHz): 26 ms each, and a browser plays it. */
export function recording(frames) {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x64]);
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

let items = 0;
/** An item of the catalog with these bytes; `more`: what its version says otherwise. */
export function itemOf(name, ext, bytes, more = {}) {
  items += 1;
  const facts = { sha256: sha256Of(bytes), ext, kind: KINDS[ext], bytes: bytes.length, class: 'media' };
  const id = `as_${String(items).padStart(20, '0')}`;
  return { id, path: name, n: 1, version: { ...facts, ...more }, alt: null, size: null, sent: bytes };
}

const inPieces = (bytes, size) =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, at) => bytes.subarray(at * size, (at + 1) * size));

/**
 * Who answers about `state.items`. `state.fails`: why no file is given; `state.cutAfter`: how many pieces come before
 * the end; `state.held`: what the second piece waits for; `state.inMemory`: the bytes a file takes there while it is
 * sent; `state.opening`: what the server does before it answers for a file; `state.unasked`: nobody is signed in.
 * Fills `state.reads`.
 */
export const linkTo = (state) => async () => {
  if (state.unasked) return { kind: 'unasked', why: 'This computer is not signed in.', fix: 'Sign in.' };
  return { kind: 'server', server: serverOf(state) };
};

function serverOf(state) {
  const itemAt = (name) => state.items.find((item) => item.path === name) ?? null;
  async function* pieces(item, { signal, moved }) {
    const all = inPieces(item.sent, 64 * 1024);
    for (const [at, piece] of all.entries()) {
      if (at === state.cutAfter) throw state.cutWith;
      if (at === 1) await state.held?.(signal);
      moved();
      yield piece;
    }
  }
  return {
    title: 'https://cms.test',
    signIn: state.signIn ?? '',
    firstRequest: (names) => names,
    async resolve(names) {
      if (state.names) throw state.names;
      return { names: names.map((name) => ({ name, item: itemAt(name), near: [] })), maxBytes: 1_000_000 };
    },
    held: async () => state.inMemory ?? 0,
    async pieces(item, reading) {
      state.reads.push(item.path);
      await state.opening?.();
      if (state.fails) throw state.fails;
      return pieces(item, reading);
    },
  };
}

/** The folder with one page `/a` that links `names`; its cache folder is that of this process until `close`. */
export async function linkedFolder() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-dev-linked-'));
  const before = process.env.FOLIWAKE_CACHE_DIR;
  process.env.FOLIWAKE_CACHE_DIR = path.join(root, 'cache');
  const cwd = path.join(root, 'site');
  await mkdir(path.join(cwd, 'content'), { recursive: true });
  const servers = [];

  const write = (names) => writeBody(names.map((name) => `[${name}](asset:${name})`).join('\n\n'));
  async function writeBody(body) {
    await writeFile(path.join(cwd, 'content/a.md'), page('a', body));
    await new Promise((resolve) => setTimeout(resolve, 80)); // past the time a change needs to settle
  }

  /** A dev server; `log`: what its terminal says. */
  async function start(state, options = {}) {
    const log = [];
    const server = createDevServer({ cwd, assetSource: linkTo(state), log: (text) => log.push(text), ...options });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const origin = `http://127.0.0.1:${server.address().port}`;
    return { server, log, origin, get: (at, init) => fetch(`${origin}${at}`, init) };
  }

  const stop = () => Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  async function close() {
    await stop();
    if (before === undefined) delete process.env.FOLIWAKE_CACHE_DIR;
    else process.env.FOLIWAKE_CACHE_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
  return { cwd, cache: path.join(root, 'cache/files/sha256'), write, writeBody, start, stop, close };
}

/** Where the link to an item leads in `foliwake dev`. */
export const addressOf = ({ version }) => `/media/.asset/${version.sha256}.${version.ext}`;
