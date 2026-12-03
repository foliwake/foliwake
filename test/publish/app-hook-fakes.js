// Fakes for the app hook tests (contract §8.7): a cache with Varnish semantics, its purger, and an app
// that receives hooks and re-reads pages through that cache.
import { createHmac } from 'node:crypto';

import { live } from './helpers.js';

export const SECRET = 'test-hook-secret-0123456789abcdef0123';

/**
 * Objects by path, each stamped with the sequence number of its insertion. A BAN is a rule recorded with
 * its own sequence number: it hides every matching object inserted before it, never one inserted after
 * (a straggler that read the old pointer and is stored after the ban survives it).
 * `.plain.html` is stored under its page's path, as the VCL's X-Cache-Path does.
 */
export function fakeVarnish(store) {
  let seq = 0;
  const objects = new Map();
  const bans = [];
  const state = { bansWork: true, failFinal: 0 };
  const keyOf = (path) => path.replace(/\.plain\.html$/, '');
  const isHtml = (path) => !path.endsWith('.json');

  function banned(path, object) {
    return bans.some((ban) => ban.seq > object.seq && ban.matches(path));
  }

  async function originGeneration() {
    const { ref, sr } = await live(store);
    return { generation: ref.generation, codeRelease: sr.code_release };
  }

  function insert(path, generation, codeRelease = null) {
    objects.set(keyOf(path), { seq: ++seq, generation, codeRelease });
  }

  async function lookup(path) {
    const object = objects.get(keyOf(path));
    if (object && !banned(keyOf(path), object)) return { status: 200, ...object, hit: true };
    const fresh = await originGeneration();
    insert(path, fresh.generation, fresh.codeRelease);
    return { status: 200, ...fresh, hit: false };
  }

  function ban(matches) {
    if (state.bansWork) bans.push({ seq: ++seq, matches });
  }

  const purger = {
    kind: 'varnish',
    target: 'varnish http://varnish:80',
    calls: [],
    async purge(request) {
      purger.calls.push(request.phase);
      if (request.phase === 'final' && state.failFinal > 0) {
        state.failFinal--;
        throw new Error('varnish is down');
      }
      if (request.allHtml || request.allMutable) ban((path) => isHtml(path) || request.allMutable);
      for (const url of request.urls) ban((path) => path === url);
    },
  };

  const probe = async (path) => {
    const answer = await lookup(path);
    return { status: answer.status, generation: answer.generation, codeRelease: answer.codeRelease };
  };

  return { state, objects, insert, lookup, purger, probe, originGeneration };
}

/**
 * The app: a fetch() that accepts signed hooks, checks the signature, and queues the pages to re-read.
 * `revalidate()` re-reads them through the cache, as the app's next visitor would.
 */
export function fakeApp(cache, { status = 200 } = {}) {
  const app = { hooks: [], reads: [], status, pending: [] };
  app.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const [t, v1] = init.headers['Foliwake-Signature'].split(',').map((part) => part.split('=')[1]);
    const expected = createHmac('sha256', SECRET).update(`${t}.${init.body}`).digest('hex');
    if (v1 !== expected) return new Response('bad signature', { status: 401 });
    if (app.status !== 200) return new Response('down', { status: app.status });
    app.hooks.push({ url: String(url), event: init.headers['Foliwake-Event'], body });
    app.pending.push(body);
    return new Response('{"ok":true}', { status: 200 });
  };
  app.revalidate = async (paths) => {
    for (const body of app.pending.splice(0)) {
      for (const path of paths ?? body.pages ?? [])
        app.reads.push({ path, expected: body.generation, got: (await cache.lookup(path)).generation });
    }
  };
  return app;
}
