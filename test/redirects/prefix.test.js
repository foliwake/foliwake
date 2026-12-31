import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRedirectObject, PREFIX_SCHEMA, REDIRECT_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { matchingRule, requestRedirectPath } from '@foliwake/release-formats/redirects';
import { readTable } from '@foliwake/tabular-core';
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import { compileRedirects, recheckRedirects } from '../../dist/redirects/compile.js';
import { buildRedirectObject, readReleaseRedirects } from '../../dist/redirects/object.js';
import { REDIRECT_COLUMNS, redirectRows } from '../../dist/redirects/rows.js';

const from = { source: 'content', path: 'moves.csv', tab: null };
const paths = { pages: new Set(['/offers', '/fixed', '/taken']) };

function compile(lines) {
  const text = 'Source,Destination,Status\n' + lines.join('\n');
  const table = readTable(Buffer.from(text), 'csv', REDIRECT_COLUMNS, undefined, { physicalLines: true });
  return compileRedirects(redirectRows(from, table), paths);
}

function stored(review) {
  const build = buildRedirectObject(review);
  assert.ok(build, JSON.stringify(review.errors));
  const root = parseRedirectObject(build.bytes, build.manifest);
  for (const { bytes, ref } of build.parts) {
    const rules = parseRedirectObject(bytes, ref);
    for (const [key, rule] of rules) root.set(key, rule);
    for (const key of rules.suppressed) root.suppressed.add(key);
  }
  return root;
}

const depth = '/a'.repeat(40);
const lines = [
  '/*,/en/*,',
  '/*.html,/*,',
  '/old/*,/new/*,308',
  '/old/*.html,/docs/*,',
  '/old/*/index.html,/blog/*,',
  '/old/*/AMP,/amp/*,',
  '/old/images/*,/offers,',
  '/old/images/*/gone,,410',
  '/old/images/X/,/fixed,302',
  '/old/no,/missing,',
  '/old/yes,/offers,',
  '/old/yes/,/missing,',
  '/old/images/stay,/fixed,',
  '/old/images/stay/,,410',
  '/old/*/stop,/absent,',
  '/taken,/fixed,',
  '/chain,/old/images/a,',
  '/closed/*,/old/yes,',
  depth + '/*,/deep/*,',
];

test('precedence and capture are independent of input order after ordinary page routing', () => {
  const cases = [
    ['/', undefined],
    ['/old', '/en/old'],
    ['/old/', '/en/old'],
    ['/Old/Hi', '/en/old/hi'],
    ['/old/Hi/AB/', '/new/hi/ab'],
    ['/old/blog/AMP/', '/amp/blog'],
    ['/old/blog/amp', '/new/blog/amp'],
    ['/old/AMP', '/new/amp'],
    ['/old/a/index.html', '/blog/a'],
    ['/old/index.html', '/docs/index'],
    ['/old/a.HTML', undefined],
    ['/old/a/.html', undefined],
    ['/intro.html/', '/intro'],
    ['/old/images/a/index.html', '/offers'],
    ['/old/images/a/gone', null],
    ['/old/images/X', '/fixed'],
    ['/old/images/stay', '/fixed'],
    ['/old/images/stay/', null],
    ['/old/yes', '/offers'],
    ['/old/yes/', undefined],
    ['/old/no', undefined],
    ['/old/no/', undefined],
    ['/old/a/stop', undefined],
    ['/closed/a', '/offers'],
    ['/chain', undefined],
    ['/taken/', undefined],
    ['/code/x', undefined],
    ['/%61', undefined],
    ['/old/%2f', undefined],
    ['/old/hi//a', undefined],
    ['/old/hi%20z', undefined],
    [depth + '/more/folders', '/deep/more/folders'],
    ['/b'.repeat(101), undefined],
  ];
  for (const order of [lines, lines.toReversed()]) {
    const table = stored(compile(order));
    for (const [raw, destination] of cases) {
      const path = requestRedirectPath(raw);
      const hit = path ? matchingRule(table, path) : undefined;
      assert.equal(hit?.destination, destination, raw);
      if (hit?.pattern) assert.equal(hit.source, path);
    }
  }
});

test('grammar rejects ambiguous patterns and excess input even when targets would be omitted', () => {
  for (const row of [
    '/old/*/,/old/*,',
    '/old/*/*,/fixed,',
    '/old/*/a/b,/fixed,',
    '/old/*.htm,/fixed,',
    '/old/*/..,/fixed,',
    '/old/*/%2A,/fixed,',
    '/old/%2A,/fixed,',
    '/old/*,/New/*,',
    '/old/*,//elsewhere/*,',
    '/old/*,/new/*.html,',
    '/old,/new/*,',
    '/code/*,/fixed,',
    depth + '/a/*,/fixed,',
  ]) {
    assert.equal(compile([row]).accepted, false, row);
  }
  assert.equal(compile(['/old/*,/fixed,', '/%6Fld/*/,,410']).errors[0].code, 'REDIRECT_DUPLICATE');
  const many = Array.from({ length: 1001 }, (_, i) => '/' + i + '/*,/absent,');
  assert.equal(compile(many).errors[0].code, 'REDIRECT_PREFIX_LIMIT');
});

test('exact bytes stay identical and suppressed sources survive recomposition', () => {
  const exact = buildRedirectObject(compile(['/x,/fixed,', '/gone,/missing,']));
  const rows = [['/x', '/fixed', 301, false, 0, 2]];
  const bytes = canonicalBytes({ schema: 'foliwake-redirects/1', rows, tables: [from] });
  assert.deepEqual(exact.bytes, bytes);
  assert.deepEqual(exact.manifest, {
    format: REDIRECT_SCHEMA,
    rows: 1,
    bytes: bytes.length,
    digest: digestBytes(bytes),
  });
  const table = stored(compile(lines));
  const checked = recheckRedirects(table.values(), { pages: new Set(['/fixed']) }, table.suppressed);
  const next = stored(checked);
  for (const path of ['/old/no', '/old/yes', '/old/yes/', '/taken', '/old/images/a']) {
    assert.equal(matchingRule(next, path), undefined, path);
  }
});

test('readers bind schema to digest, reject malformed exceptions and distinguish future formats', async () => {
  const { bytes, manifest } = buildRedirectObject(compile(['/*,/en/*,']));
  assert.equal(manifest.format, PREFIX_SCHEMA);
  assert.equal(parseRedirectObject(bytes, { ...manifest, format: REDIRECT_SCHEMA }), null);
  for (const suppressed of [null, ['/*'], ['/q', '/q'], ['/b', '/a'], ['/../../x'], ['/**']]) {
    const changed = canonicalBytes({ ...JSON.parse(bytes), suppressed });
    const forged = { ...manifest, digest: digestBytes(changed), bytes: changed.length };
    assert.equal(parseRedirectObject(changed, forged), null);
  }
  const redirects = { ...manifest, format: 'foliwake-redirects/3' };
  await assert.rejects(readReleaseRedirects({}, '', { redirects }), { code: 'PUBLISH_REDIRECTS_UNSUPPORTED' });
});

test('destination advice identifies the invalid pattern and mentions chains only for matching prefixes', () => {
  assert.match(compile(['/old/*,/New/*,']).errors[0].fix, /lower-case/);
  assert.match(compile(['/old,/new/*,']).errors[0].fix, /source with a star/);
  assert.match(compile(['/old/*,/old/*,']).errors[0].fix, /different/);
  const missing = '/old,/new/page,';
  assert.doesNotMatch(compile([missing]).omitted[0].fix, /prefix/);
  assert.doesNotMatch(compile([missing, '/else/*,/fixed,']).omitted[0].fix, /prefix/);
  assert.match(compile([missing, '/new/*,/fixed,']).omitted[0].fix, /prefix/);
});
