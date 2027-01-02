// The answers of a lookup over HTTP (docs/contracts/releases-delivery.md §3.10): records, lists, whole files, the
// errors, caching and entity tags; earlier versions; what a read costs; damage; a preview; deliveries without lookups.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createReaderGrantVerifier, WORKER_READ_LIMITS } from '@foliwake/origin/server';

import { GRANT, grantFor, ISSUER, PUBLIC_KEYS, RESULT } from '../helpers/grant-fixture.js';
import { done, lookupSite, PRIVATE_TEXT, recipe, recipesCollection, T, withSite } from './lookup-site.js';
import { errorOf, served } from './serving.js';

const by = { requestedBy: 'test' };

/** Publishes the lookup of the rows; its version. */
async function published(site, rows = null) {
  if (rows !== null) await site.writeRecipes(rows);
  const preview = await site.publisher.preview(by);
  done(preview);
  const expect = { preview: preview.siteRelease };
  done(await site.publisher.publish({ ...by, pages: [], collections: ['recipes'], expect }));
  return (await site.entry('live')).version;
}

test(
  'the current version: its summary, its caching and its entity tag; before the first one 404 not_published',
  T,
  withSite({}, async (site) => {
    await served(site.store, async (get) => {
      const nothing = await get('/data/recipes.json');
      assert.deepEqual(errorOf(nothing), [404, 'not_published']);
      assert.equal(nothing.headers.get('cdn-cache-control'), 'max-age=60');
      const version = await published(site);
      const answer = await get('/data/recipes.json?offset=5&limit=1&other=1');
      assert.deepEqual(answer.json(), {
        count: 3,
        defaultLanguage: 'en',
        fields: ['hint', 'minutes', 'tags', 'title'],
        languages: ['de', 'en'],
        scopes: ['home', 'inn'],
        version,
      });
      assert.equal(answer.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(answer.headers.get('cache-control'), 'public, max-age=0');
      assert.equal(answer.headers.get('cdn-cache-control'), 'max-age=300, stale-if-error=86400');
      assert.equal(answer.headers.get('x-site-generation'), '2');
      const etag = answer.headers.get('etag');
      assert.match(etag, /^"l1-[0-9a-f]{64}"$/);
      const same = await get('/data/recipes.json', { headers: { 'If-None-Match': etag } });
      assert.deepEqual([same.status, same.text], [304, '']);
      const malformed = await get('/data/recipes.json?limit=x');
      assert.equal(malformed.status, 400, 'refused by the rule of indexes before anything is read');
    });
  }),
);

test(
  'a record, a list in the asked order and a whole file, without a text of another language',
  T,
  withSite({}, async (site) => {
    const version = await published(site);
    const below = `/data/recipes/${version}`;
    await served(site.store, async (get) => {
      const soup = { fields: { hint: null, minutes: 10, tags: ['warm', 'quick'], title: 'Soup (de)' }, key: 'soup' };
      const one = await get(`${below}/de/home/soup.json`);
      assert.deepEqual(one.json(), soup);
      assert.equal(one.headers.get('cache-control'), 'public, max-age=86400');
      assert.equal(one.headers.get('cdn-cache-control'), 'max-age=86400');
      assert.ok(one.headers.get('cache-tag'), 'a cache that purges by tag can drop it');
      const list = await get(`${below}/de/home.json?keys=soup,missing,bread,soup&other=1`);
      const { language, scope, records } = list.json();
      assert.deepEqual([language, scope], ['de', 'home']);
      assert.deepEqual(
        records.map((record) => record?.key ?? null),
        ['soup', null, 'bread', 'soup'],
      );
      assert.deepEqual(records[0], soup);
      const other = await get(`${below}/de/home.json?keys=bread,soup`);
      assert.notEqual(other.headers.get('etag'), list.headers.get('etag'));
      const whole = await get(`${below}/de/home.json`);
      assert.deepEqual(
        whole.json().records.map((record) => record.key),
        ['bread', 'soup'],
      );
      const head = await get(`${below}/de/home.json`, { method: 'HEAD' });
      assert.deepEqual([head.status, head.text], [200, '']);
      assert.equal(head.headers.get('etag'), whole.headers.get('etag'));
      assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(whole.text)));
      for (const path of ['/de/home/soup.json', '/de/home.json?keys=soup', '/de/home.json']) {
        const { headers } = await get(below + path);
        const again = await get(below + path, { headers: { 'If-None-Match': headers.get('etag') } });
        assert.deepEqual([again.status, again.text], [304, '']);
      }
      for (const { text } of [one, list, whole]) assert.ok(!text.includes(PRIVATE_TEXT) && !text.includes('note'));
    });
  }),
);

test(
  'every error is JSON with its code, and only what can change is kept briefly',
  T,
  withSite({}, async (site) => {
    const version = await published(site);
    const below = `/data/recipes/${version}`;
    const never = `cp_${'0'.repeat(64)}`;
    const many = Array.from({ length: 101 }, (_, i) => i).join(',');
    const errors = [
      [`${below}/fr/home.json`, 404, 'unknown_language'],
      [`${below}/DE/home.json`, 404, 'unknown_language'],
      [`${below}/de/barn.json`, 404, 'unknown_scope'],
      [`${below}/de.json`, 404, 'unknown_scope'],
      [`${below}/de/home/Soup.json`, 404, 'unknown_key'],
      [`${below}/de/home/soup`, 404, 'unknown_key'],
      [`${below}/de/inn/10/more.json`, 404, 'unknown_key'],
      [`${below}/de/home.json?keys=`, 400, 'bad_keys'],
      [`${below}/de/home.json?keys=a&keys=b`, 400, 'bad_keys'],
      [`${below}/de/home.json?keys=a,,b`, 400, 'bad_keys'],
      [`${below}/de/home.json?keys=a b`, 400, 'bad_keys'],
      [`${below}/de/home.json?keys=${many}`, 400, 'bad_keys'],
      [`/data/recipes/${never}/de/home.json`, 404, 'unknown_version'],
      ['/data/recipes/cp_12/de/home.json', 404, 'unknown_version'],
      ['/data/recipes/cp_12/de/HOME/1.json', 404, 'unknown_version'],
    ];
    await served(site.store, async (get) => {
      for (const [path, status, code] of errors) {
        const answer = await get(path);
        assert.deepEqual(errorOf(answer), [status, code], path);
        assert.equal(answer.headers.get('content-type'), 'application/json; charset=utf-8');
        const isShort = ['unknown_language', 'unknown_scope', 'unknown_key'].includes(code);
        assert.equal(answer.headers.get('cdn-cache-control'), isShort ? 'max-age=60' : null, path);
        if (!isShort) assert.equal(answer.headers.get('cache-control'), 'no-store', path);
      }
      const elsewhere = await get(`/data/other/${version}/de/home.json`);
      assert.match(elsewhere.headers.get('content-type'), /^text\/plain/, 'no lookup has this address');
      assert.equal((await get(`${below}/de/home.json`, { method: 'POST' })).status, 405);
      const exactly = await get(`${below}/de/home.json?keys=${many.slice(0, many.lastIndexOf(','))}`);
      assert.equal(exactly.json().records.length, 100);
    });
  }),
);

test('a collection without scopes has no scope in its addresses', T, async () => {
  const collection = recipesCollection({}, (c) => ({ ...c, scope: undefined }));
  const site = await lookupSite({ code: { collection } });
  try {
    const version = await published(site);
    await served(site.store, async (get) => {
      assert.equal((await get('/data/recipes.json')).json().scopes, null);
      const below = `/data/recipes/${version}`;
      assert.equal((await get(`${below}/en/10.json`)).json().fields.title, 'Salad');
      const list = (await get(`${below}/en.json?keys=10,x`)).json();
      assert.deepEqual([list.scope, list.records.length, list.records[1]], [null, 2, null]);
      assert.equal((await get(`${below}/en.json`)).json().records.length, 3);
    });
  } finally {
    await site.close();
  }
});

/** Gets of one request on a new origin, by kind of key. */
async function readsOf(store, path) {
  return served(store, async (get) => {
    store.log.length = 0;
    const cold = await get(path);
    const keys = store.log.map(([op, key]) => `${op} ${key.replace(/[0-9a-f]{32,64}/, '…')}`);
    store.log.length = 0;
    const warm = await get(path);
    return { status: cold.status, warm: warm.status, cold: keys, repeat: store.log.length };
  });
}

test(
  'an old version after 200 releases: the same few reads as at once, and one when it was read before',
  { timeout: 300_000 },
  withSite({}, async (site) => {
    const first = await published(site);
    const path = `/data/recipes/${first}/en/home/soup.json`;
    const before = await readsOf(site.store, path);
    await published(site, [recipe('soup', 'Newer')]);
    for (let i = 0; i < 100; i++) {
      done(await site.publisher.publish({ ...by, pages: ['help'] }));
      done(await site.publisher.unpublish({ ...by, pages: ['help'] }));
    }
    const { generation } = await site.json('refs/live.json');
    assert.ok(generation > 200);
    const after = await readsOf(site.store, path);
    assert.deepEqual([after.status, after.warm], [200, 200]);
    assert.deepEqual(after.cold, before.cold);
    assert.deepEqual(after.cold, [
      'get refs/live.json',
      'get site-releases/sr_….json',
      'get lookups/history/sha256/…',
      'get lookups/versions/….json',
      'get lookups/files/sha256/…',
    ]);
    assert.equal(after.repeat, 1, 'the live reference is read for every request');
  }),
);

test(
  'a rollback, and a later version after it: every version that was live is answered, a lost one is not',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const { site_release: first } = await site.json('refs/live.json');
    const two = await published(site, [recipe('soup', 'Second')]);
    done(await site.publisher.rollback({ ...by, to: first }));
    const three = await published(site, [recipe('soup', 'Third')]);
    await site.writeRecipes([recipe('soup', 'Only previewed')]);
    done(await site.publisher.preview(by));
    const { version: seen } = await site.entry('preview');
    const titleAt = (version) => `/data/recipes/${version}/en/home/soup.json`;
    await served(site.store, async (get) => {
      const titles = [];
      for (const version of [one, two, three]) titles.push((await get(titleAt(version))).json().fields.title);
      assert.deepEqual(titles, ['Soup', 'Second', 'Third']);
      assert.deepEqual(errorOf(await get(titleAt(seen))), [404, 'unknown_version']);
    });
    const preview = { channel: 'preview' };
    await served(
      site.store,
      async (get) => {
        assert.equal((await get('/data/recipes.json')).json().version, seen);
        const own = await get(titleAt(seen));
        assert.equal(own.json().fields.title, 'Only previewed');
        assert.equal(own.headers.get('cache-control'), 'no-store, private');
        assert.equal((await get(titleAt(one))).json().fields.title, 'Soup', 'by the history of live');
      },
      preview,
    );
  }),
);

test(
  'an output that left the code: nothing is current, and earlier versions are still answered, in a preview too',
  T,
  withSite({}, async (site) => {
    const version = await published(site);
    const collection = recipesCollection({}, (c) => ({ ...c, outputs: undefined }));
    await site.workspace.write('collections/recipes.json', JSON.stringify(collection));
    await site.workspace.commit('no lookup');
    const { codeRelease } = await site.publisher.prepareCode(by);
    done(await site.publisher.promoteCode({ ...by, codeRelease }));
    done(await site.publisher.preview(by));
    const answers = async (get) => {
      assert.deepEqual(errorOf(await get('/data/recipes.json')), [404, 'not_published']);
      assert.equal((await get(`/data/recipes/${version}/en/home/soup.json`)).status, 200);
    };
    await served(site.store, answers);
    await served(site.store, answers, { channel: 'preview' });
  }),
);

test(
  'a damaged or missing object is 503 without its text, and is read again when it is back',
  T,
  withSite({}, async (site) => {
    const version = await published(site);
    const path = `/data/recipes/${version}/en/home/soup.json`;
    for (const kind of ['history', 'versions', 'files']) {
      let isBroken = true;
      const broken = {
        ...site.store,
        async get(key) {
          const object = await site.store.get(key);
          if (!isBroken || !key.startsWith(`lookups/${kind}/`)) return object;
          return kind === 'files' ? { status: 'missing' } : { ...object, body: Buffer.from('{"fields":"bad"}') };
        },
      };
      await served(broken, async (get) => {
        const answer = await get(path);
        assert.deepEqual(errorOf(answer), [503, 'unavailable'], kind);
        assert.equal(answer.headers.get('retry-after'), '30');
        assert.equal(answer.headers.get('cache-control'), 'no-store');
        isBroken = false;
        assert.equal((await get(path)).status, 200);
      });
    }
  }),
);

test(
  'a grant means nothing to a lookup: with the header the answer is the ordinary one',
  T,
  withSite({}, async (site) => {
    const version = await published(site);
    const path = `/data/recipes/${version}/en/home/soup.json`;
    const readerGrants = createReaderGrantVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS });
    await served(
      site.store,
      async (get) => {
        for (const address of [path, '/data/recipes.json']) {
          const plain = await get(address);
          for (const grant of [await grantFor(address), 'not-a-grant']) {
            const answer = await get(address, { headers: { [GRANT]: grant } });
            assert.deepEqual([answer.status, answer.text], [200, plain.text]);
            assert.equal(answer.headers.get('cache-control'), plain.headers.get('cache-control'));
            assert.equal(answer.headers.get(RESULT), null);
          }
        }
      },
      { readerGrants },
    );
  }),
);

test(
  'a delivery with bounded reads answers no lookup, says so, and reads nothing of it',
  T,
  withSite({}, async (site) => {
    const version = await published(site);
    const bounded = { readLimits: WORKER_READ_LIMITS };
    await served(
      site.store,
      async (get) => {
        site.store.log.length = 0;
        const records = await get(`/data/recipes/${version}/en/home.json`);
        assert.ok(!JSON.stringify(site.store.log).includes('lookups/'), 'only the release, which names the lookup');
        for (const answer of [records, await get('/data/recipes.json')]) {
          assert.deepEqual(errorOf(answer), [404, 'not_served']);
          assert.equal(answer.headers.get('x-lookup-unavailable'), 'delivery');
          assert.equal(answer.headers.get('cache-control'), 'no-store');
          assert.equal(answer.headers.get('cdn-cache-control'), null);
        }
      },
      bounded,
    );
  }),
);

const SEGMENT = `cp_${'0123456789abcdef'.repeat(4)}`;
const FRONT = (title, path) => `---\nid: ${title}\npath: ${path}\ntitle: ${title}\n---\n\n# ${title}\n`;

/** How many store requests a path without an answer makes on a new origin of a channel. */
const readsOfMiss = (store, path, channel) =>
  served(
    store,
    async (get) => {
      store.log.length = 0;
      assert.equal((await get(path)).status, 404);
      return store.log.length;
    },
    { channel },
  );

test(
  'a site without a lookup keeps every address: a page and an index whose segment looks like a version',
  T,
  async () => {
    const query = `version: 1\nindices:\n  all:\n    include: ["/**"]\n    target: /docs/${SEGMENT}/intro.json\n    properties: [title]\n`;
    const files = { 'content/intro.md': FRONT('intro', `/docs/${SEGMENT}/intro`), 'query.yaml': query };
    const site = await lookupSite({ code: { collection: null }, files });
    try {
      done(await site.publisher.publish({ ...by, pages: ['intro'] }));
      done(await site.publisher.preview(by));
      await served(site.store, async (get) => {
        const page = await get(`/docs/${SEGMENT}/intro`);
        assert.deepEqual([page.status, page.text.includes('intro')], [200, true]);
        assert.equal((await get(`/docs/${SEGMENT}/intro.json`)).json().data[0].title, 'intro');
        for (const channel of ['live', 'preview']) {
          const reads = await readsOfMiss(site.store, `/docs/${SEGMENT}/other`, channel);
          assert.equal(reads, await readsOfMiss(site.store, '/docs/other', channel), `no read more: ${channel}`);
        }
        for (const path of [`/docs/${SEGMENT}/other.json`, `/docs/${SEGMENT}/Other.json`, `/docs/CP_1/en.json`]) {
          const answer = await get(path);
          assert.equal(answer.status, 404);
          assert.ok(!answer.headers.get('content-type').includes('json'), path);
        }
      });
    } finally {
      await site.close();
    }
  },
);

test(
  'below the address of a lookup every wrong address is told in JSON; an encoded comma is a comma',
  T,
  withSite({ rows: [recipe('Soup', 'Capital'), recipe('bread', 'Bread')] }, async (site) => {
    const version = await published(site);
    await served(site.store, async (get) => {
      const wrong = [
        `/CP_${version.slice(3)}/en.json`,
        '/cp_1/en/home.json',
        '/en/home/Soup.json',
        `/${SEGMENT}/en.json`,
      ];
      for (const path of wrong)
        assert.deepEqual(errorOf(await get(`/data/recipes${path}`)), [404, 'unknown_version'], path);
      const below = `/data/recipes/${version}/en/home`;
      assert.equal((await get(`${below}/Soup.json`)).json().fields.title, 'Capital', 'a key may have capital letters');
      assert.deepEqual(errorOf(await get(`${below}/soup.json`)), [404, 'unknown_key']);
      const plain = await get(`${below}.json?keys=Soup,bread`);
      assert.equal((await get(`${below}.json?keys=Soup%2Cbread`)).text, plain.text);
    });
  }),
);

const KIB = 1024;

test('a list of 100 large records is not built for HEAD or If-None-Match, and a list has a limit', T, async () => {
  const text = (i) => `${i} `.padEnd(40 * KIB, 'x');
  const rows = Array.from({ length: 100 }, (_, i) => recipe(`r${i}`, `R${i}`, { hint: { en: text(i) } }));
  const site = await lookupSite({
    rows,
    code: { collection: recipesCollection({ languages: ['en'], fields: ['hint'] }) },
  });
  try {
    const version = await published(site);
    await served(site.store, async (get) => {
      const below = `/data/recipes/${version}/en/home.json`;
      const list = `${below}?keys=${rows
        .map((row) => row.id)
        .reverse()
        .join(',')}`;
      const whole = await get(list);
      assert.deepEqual(
        whole.json().records.map((record) => record.key),
        rows.map((row) => row.id).reverse(),
      );
      assert.equal(whole.headers.get('content-length'), String(Buffer.byteLength(whole.text)));
      assert.ok(whole.text.length > 4_000_000);
      const before = process.memoryUsage().arrayBuffers;
      let peak = 0;
      const ask = async (init) => {
        const { status } = await get(list, init);
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
        return status;
      };
      const heads = await Promise.all(Array.from({ length: 50 }, () => ask({ method: 'HEAD' })));
      const same = { headers: { 'If-None-Match': whole.headers.get('etag') } };
      const unchanged = await Promise.all(Array.from({ length: 50 }, () => ask(same)));
      assert.deepEqual([...new Set(heads), ...new Set(unchanged)], [200, 304]);
      assert.ok(peak < 20 * KIB * KIB, `${peak} bytes for 100 answers without a body; their bodies are 400 MiB`);
      const repeated = `${below}?keys=${Array.from({ length: 100 }, (_, i) => `r${i % 2}`).join(',')}`;
      assert.equal((await get(repeated)).status, 200);
    });
  } finally {
    await site.close();
  }
});

test('a list over the limit is refused with the limit, also when it repeats one record', T, async () => {
  const rows = [recipe('soup', 'Soup', { hint: { en: 'x'.repeat(60 * KIB) } })];
  const site = await lookupSite({ rows });
  try {
    const version = await published(site);
    await served(site.store, async (get) => {
      const list = (times) => `/data/recipes/${version}/en/home.json?keys=${Array(times).fill('soup').join(',')}`;
      assert.equal((await get(list(80))).status, 200);
      const refused = await get(list(90));
      assert.deepEqual(errorOf(refused), [400, 'list_too_large']);
      assert.match(refused.json().error.message, /at most 5242880 bytes/);
      assert.equal(refused.headers.get('cache-control'), 'no-store');
    });
  } finally {
    await site.close();
  }
});

const LANGUAGES = ['en', 'de', 'fr'];
const inAll = (text) => Object.fromEntries(LANGUAGES.map((language) => [language, `${text} (${language})`]));

test('1,500 records in three languages, and 200 requests at once that share their reads', T, async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => recipe(`r${i}`, '', { title: inAll(`Recipe ${i}`) }));
  const site = await lookupSite({ rows, code: { collection: recipesCollection({ languages: LANGUAGES }) } });
  try {
    const version = await published(site);
    const below = `/data/recipes/${version}`;
    await served(site.store, async (get) => {
      assert.equal((await get('/data/recipes.json')).json().count, 1500);
      for (const language of LANGUAGES) {
        const { records } = (await get(`${below}/${language}/home.json`)).json();
        assert.equal(records.length, 1500);
        assert.ok(records.every(({ fields }) => fields.title.endsWith(`(${language})`)));
      }
    });
    const pathsOf = {
      records: (i) => `${below}/en/home/r${i}.json`,
      lists: (i) => `${below}/en/home.json?keys=r${i},r${i + 1},none,r${i}`,
    };
    for (const pathOf of Object.values(pathsOf)) {
      await served(site.store, async (get) => {
        site.store.log.length = 0;
        const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => get(pathOf(i))));
        assert.ok(answers.every(({ status }) => status === 200));
        const objects = site.store.log.filter(([, key]) => key.startsWith('lookups/'));
        assert.equal(objects.length, 3, 'the history, the version and the file, each read once');
      });
    }
  } finally {
    await site.close();
  }
});
