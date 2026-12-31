// The files of the sitemap of site.yaml, as a pure function of a release (dist/publish/sitemap-build.js): their bytes,
// where the parts end, what a change of the pages changes, and the limits.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { accessRulesOf } from '@foliwake/release-formats/advertised';
import { parseSitemapManifest, sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { SITEMAP_BUILD_LIMITS, planSitemap } from '../../dist/publish/sitemap-build.js';
import { canonicalBytes, digestBytes, sha256Hex } from '../../dist/shared/canonical.js';

const ORIGIN = 'https://www.example.com';
const entry = (path, fields) => ({ page_id: `id${path}`, metadata: { title: path, ...(fields ? { fields } : {}) } });
const entriesOf = (paths) => Object.fromEntries(paths.map((path) => [path, entry(path)]));

function sideOf(entries, facts = {}) {
  const none = { access: { state: 'none' }, accessDigest: null, chrome: null, closedWithoutRules: false };
  return { setting: { target: '/sitemap.xml' }, entries, ...none, ...facts };
}

function rules(text) {
  const bytes = Buffer.from(`version: 1\n${text}`);
  const accessDigest = digestBytes(bytes);
  return { access: accessRulesOf(accessDigest, bytes), accessDigest };
}

const plan = (entries, facts, limits) => planSitemap(sideOf(entries, facts), ORIGIN, limits);
const manifestOf = ({ build }) => parseSitemapManifest(build.manifest.bytes);
const textOf = ({ bytes }) => bytes.toString('utf8');
const locsOf = (file) => [...textOf(file).matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, address]) => address);

/** The parts of a build, checked against its manifest, its index and its list of pages. */
function partsOf(result) {
  const { build } = result;
  const manifest = manifestOf(result);
  const [index, ...parts] = build.files;
  assert.equal(manifest.index, index.digest);
  assert.deepEqual(
    manifest.parts.map(([, digest]) => digest),
    parts.map(({ digest }) => digest),
  );
  for (const file of [...build.files, build.manifest]) assert.equal(digestBytes(file.bytes), file.digest);
  const listed = parts.map((part) => locsOf(part).map((address) => address.slice(ORIGIN.length)));
  assert.deepEqual(listed.flat(), build.paths);
  assert.deepEqual(
    manifest.parts.map(([first, , urls]) => [first, urls]),
    listed.map((paths) => [paths[0], paths.length]),
  );
  assert.equal(locsOf(index).length, parts.length);
  return listed;
}

/** Distinct page paths in no order, the same for each run. */
const manyPaths = (count, salt = '') =>
  Array.from({ length: count }, (_, i) => `/p-${sha256Hex(`${salt}${i}`).slice(0, 12)}`);

test('a small site has an index and one part, byte for byte', () => {
  const result = plan(entriesOf(['/uk/prices', '/', '/prices']));
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const space = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
  const [index, part] = result.build.files.map(textOf);
  assert.equal(
    index,
    `${head}<sitemapindex ${space}>\n<sitemap><loc>${ORIGIN}/sitemap-1.xml</loc></sitemap>\n</sitemapindex>\n`,
  );
  const urls = ['/', '/prices', '/uk/prices'].map((path) => `<url><loc>${ORIGIN}${path}</loc></url>\n`).join('');
  assert.equal(part, `${head}<urlset ${space}>\n${urls}</urlset>\n`);
  const manifest = { schema: 'sitemap/1', origin: ORIGIN, target: '/sitemap.xml', access: null };
  const digests = result.build.files.map(({ digest }) => digest);
  const expected = { ...manifest, index: digests[0], urls: 3, parts: [['/', digests[1], 3]] };
  assert.deepEqual(manifestOf(result), expected);
  assert.deepEqual(result.build.manifest.bytes, canonicalBytes(expected));
  assert.deepEqual(result.build.entry, {
    manifest: result.build.manifest.digest,
    origin: ORIGIN,
    target: '/sitemap.xml',
    parts: 1,
    urls: 3,
  });
  assert.equal(
    sitemapManifestKey(result.build.manifest.digest),
    `sitemap-manifests/sha256/${sha256Hex(canonicalBytes(expected))}`,
  );
});

test('only pages that may be advertised are listed, and the manifest names the rules', () => {
  const entries = {
    ...entriesOf(['/', '/nav', '/members/a', '/prices']),
    '/old': entry('/old', { robots: 'noindex' }),
  };
  const access = rules('allow: ["/**"]\ndeny: ["/members/**"]\n');
  const result = plan(entries, { ...access, chrome: { header: '/nav' } });
  assert.deepEqual(result.build.paths, ['/', '/prices']);
  assert.equal(manifestOf(result).access, access.accessDigest);
});

test('a target in a folder lists what is below the folder', () => {
  const entries = entriesOf(['/', '/news', '/news/a', '/news/b/c', '/newsroom']);
  const result = plan(entries, { setting: { target: '/news/map.xml' } });
  assert.deepEqual(result.build.paths, ['/news/a', '/news/b/c']);
  assert.deepEqual(locsOf(result.build.files[0]), [`${ORIGIN}/news/map-1.xml`]);
});

test('there is none, with the reason: no address, no page, a deny of a route of it, a closed delivery', () => {
  const entries = entriesOf(['/a']);
  const noAddress = planSitemap(sideOf(entries), null);
  assert.deepEqual([noAddress.build, noAddress.none], [undefined, 'no-address']);
  assert.match(noAddress.why, /no live address/);
  const damaged = { access: accessRulesOf(digestBytes(Buffer.from('x')), null) };
  for (const [result, none, why] of [
    [plan({}), 'no-pages', /no page may be listed/],
    [plan(entries, rules('allow: ["/b"]\n')), 'no-pages', /no page may be listed/],
    [plan(entries, rules('allow: ["/**"]\ndeny: ["/sitemap.xml"]\n')), 'closed', /matches \/sitemap\.xml/],
    [plan(entries, rules('allow: ["/**"]\ndeny: ["/sitemap-1.xml"]\n')), 'closed', /matches \/sitemap-1\.xml/],
    [plan(entries, { closedWithoutRules: true }), 'closed', /closes every page/],
    [plan(entries, damaged), 'closed', /missing/],
  ]) {
    assert.equal(result.none, none);
    assert.match(result.why, why);
  }
});

test('the bytes depend on the set of pages alone, not on their order or their text', () => {
  const paths = manyPaths(12_000);
  const one = plan(entriesOf(paths)).build;
  const other = plan(entriesOf([...paths].reverse())).build;
  assert.deepEqual(other.manifest.bytes, one.manifest.bytes);
  const retitled = Object.fromEntries(paths.map((path) => [path, { ...entry(path), body: 'sha256:other' }]));
  assert.deepEqual(plan(retitled).build.entry, one.entry);
});

test('parts end by the hash of a path and never pass 10,000 addresses', () => {
  const listed = partsOf(plan(entriesOf(manyPaths(60_000))));
  assert.ok(listed.length > 6 && listed.length < 30, `${listed.length} parts`);
  const ends = (path) => Number.parseInt(sha256Hex(path).slice(0, 8), 16) < 2 ** 32 / 5_000;
  for (const [i, paths] of listed.entries()) {
    const isLast = i === listed.length - 1;
    assert.ok(paths.length <= 10_000);
    assert.ok(isLast || paths.length === 10_000 || ends(paths.at(-1)), `part ${i + 1} ends for a reason`);
    assert.equal(paths.slice(0, -1).some(ends), false, `part ${i + 1} has no end inside`);
  }
});

test('a change of pages changes the parts around it, up to the next end that stayed', () => {
  const limits = { ...SITEMAP_BUILD_LIMITS, averageUrls: 50, partUrls: 100 };
  let paths = new Set(manyPaths(5_000));
  let digests = new Set(plan(entriesOf([...paths]), {}, limits).build.files.map(({ digest }) => digest));
  for (let round = 0; round < 40; round++) {
    const sorted = [...paths].sort();
    const gone = sorted[(round * 131) % sorted.length];
    paths = new Set([...paths, ...manyPaths(1, `new-${round}-`)]);
    paths.delete(gone);
    const result = plan(entriesOf([...paths]), {}, limits);
    partsOf(result);
    const changed = result.build.files.filter(({ digest }) => !digests.has(digest)).length;
    // Two pages: the index, and for each page the parts up to the next end by hash.
    assert.ok(changed <= 20, `round ${round}: ${changed} of ${result.build.files.length} files changed`);
    digests = new Set(result.build.files.map(({ digest }) => digest));
  }
});

test('a page that ends a part splits it when it comes, and joins the two when it goes', () => {
  const limits = { ...SITEMAP_BUILD_LIMITS, averageUrls: 50 };
  const ends = (path) => Number.parseInt(sha256Hex(path).slice(0, 8), 16) < 2 ** 32 / 50;
  const paths = manyPaths(400);
  const end = paths.filter(ends).sort()[1];
  const without = paths.filter((path) => path !== end);
  const joined = partsOf(plan(entriesOf(without), {}, limits));
  const split = partsOf(plan(entriesOf(paths), {}, limits));
  assert.equal(split.length, joined.length + 1);
  assert.deepEqual(partsOf(plan(entriesOf(without), {}, limits)), joined);
});

test('a part ends before its bytes would pass the limit, counted with its first and last lines', () => {
  const limits = { ...SITEMAP_BUILD_LIMITS, averageUrls: 1, partBytes: 1_000 };
  const never = { ...limits, averageUrls: 2 ** 32 };
  const result = plan(entriesOf(manyPaths(100)), {}, never);
  const listed = partsOf(result);
  const sizes = result.build.files.slice(1).map(({ bytes }) => bytes.byteLength);
  const line = `<url><loc>${ORIGIN}${listed[0][0]}</loc></url>\n`.length;
  assert.ok(sizes.every((size) => size <= 1_000));
  assert.ok(
    sizes.slice(0, -1).every((size) => size + line > 1_000),
    'and not earlier',
  );
  assert.equal(partsOf(plan(entriesOf(manyPaths(5)), {}, limits)).length, 5, 'every path ends a part');
});

test('what does not fit is refused and never cut short', () => {
  const entries = entriesOf(manyPaths(30));
  const refused = (limits, expected) =>
    assert.throws(
      () => plan(entries, {}, { ...SITEMAP_BUILD_LIMITS, ...limits }),
      (error) => error.code === 'PUBLISH_SITEMAP_LIMIT' && expected.test(error.message),
    );
  refused({ partUrls: 10, parts: 2 }, /would have 3 parts; at most 2 are allowed; nothing is truncated/);
  refused({ partUrls: 1, objectBytes: 1_000 }, /has an index of \d+ bytes; at most 1000/);
  refused({ addressChars: 30 }, /an address of 38 characters; at most 30/);
  // The addresses of the parts count too: /sitemap-1.xml is longer than the only page.
  const short = () => plan(entriesOf(['/a']), {}, { ...SITEMAP_BUILD_LIMITS, addressChars: 30 });
  assert.throws(short, /an address of 37 characters; at most 30/);
  assert.equal(partsOf(plan(entries, {}, { ...SITEMAP_BUILD_LIMITS, partUrls: 10, parts: 3 })).length, 3);
});

test('the list of parts has the ceiling of a Worker too', () => {
  const entries = entriesOf(manyPaths(30));
  const limits = { ...SITEMAP_BUILD_LIMITS, partUrls: 1 };
  const { files, manifest } = plan(entries, {}, limits).build;
  const between = Math.max(files[0].bytes.byteLength, manifest.bytes.byteLength) - 1;
  const what = manifest.bytes.byteLength > files[0].bytes.byteLength ? /a list of parts/ : /an index/;
  assert.throws(() => plan(entries, {}, { ...limits, objectBytes: between }), what);
});

test('a manifest that does not add up is not read', () => {
  const good = manifestOf(plan(entriesOf(manyPaths(40)), {}, { ...SITEMAP_BUILD_LIMITS, partUrls: 10 }));
  const read = (change) => parseSitemapManifest(canonicalBytes({ ...good, ...change }));
  assert.deepEqual(read({}), good);
  const [first, second, ...rest] = good.parts;
  for (const change of [
    { schema: 'sitemap/2' },
    { more: 1 },
    { origin: `${ORIGIN}/` },
    { origin: 'ftp://www.example.com' },
    { target: '/media/map.xml' },
    { access: 'none' },
    { index: 'sha256:1' },
    { urls: good.urls + 1 },
    { urls: 0, parts: [] },
    { parts: [second, first, ...rest] },
    { parts: [[...first, 1], second, ...rest] },
    { parts: [[first[0], 'x', first[2]], second, ...rest] },
  ]) {
    assert.equal(read(change), null, JSON.stringify(change).slice(0, 80));
  }
  assert.equal(parseSitemapManifest(Buffer.from('{')), null);
  assert.equal(parseSitemapManifest(Buffer.from('[]')), null);
});
