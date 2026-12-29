import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { matchingRule, redirectDestination, redirectLocation, redirectPath } from '@foliwake/release-formats/redirects';
import { parseSiteConfig } from '@foliwake/release-formats/site-config';
import { parseRawTable, readTable, tableBytes } from '@foliwake/tabular-core';

import { compileRedirects } from '../../dist/redirects/compile.js';
import { REDIRECT_COLUMNS, redirectRows } from '../../dist/redirects/rows.js';

const from = { source: 'content', path: 'moves.csv', tab: null };
const header = 'Source,Destination,Status\n';

function csv(text) {
  return readTable(Buffer.from(text), 'csv', REDIRECT_COLUMNS, undefined, { physicalLines: true });
}

function review(text, pages = ['/end'], fragments = []) {
  const input = redirectRows(from, csv(header + text));
  return compileRedirects(input, { pages: new Set(pages), fragments: new Set(fragments) });
}

test('site.yaml accepts CSV and Sheet sources, defaults and rejects ambiguous locations', () => {
  const parse = (text) => parseSiteConfig(Buffer.from('version: 1\nredirects:\n  from:\n' + text));
  const config = parse('    - path: moves.csv\n    - { source: articles, path: Moves, tab: Old }');
  assert.deepEqual(config.config.redirects, [from, { source: 'articles', path: 'Moves', tab: 'Old' }]);
  for (const item of ['{}', '{ path: ../x }', '{ path: x.csv, tab: A }', '{ path: x.json }', '{ path: /root }']) {
    assert.ok(parse('    - ' + item).problems);
  }
  assert.ok(parse('    - path: moves.csv\n    - path: moves.csv').problems);
  assert.equal(Object.hasOwn(parseSiteConfig(Buffer.from('version: 1')).config, 'redirects'), false);
});

test('address matching decodes once, uses NFC and keeps case and extensions distinct', () => {
  assert.equal(redirectPath('/caf%65%CC%81/'), '/caf%C3%A9/');
  assert.equal(redirectPath('/café'), '/caf%C3%A9');
  assert.equal(redirectPath('/%2520'), '/%2520');
  assert.equal(redirectPath('/a%20b'), '/a%20b');
  const { rules } = review('/A,/end,\n/a/,/end,302\n/a.html,/end,308\n/A/,,410');
  const index = new Map(rules.map((r) => [r.source, r]));
  assert.equal(matchingRule(index, '/A').status, 301);
  assert.equal(matchingRule(index, '/A/').status, 410);
  assert.equal(matchingRule(index, '/a').status, 302);
  assert.equal(matchingRule(index, '/a.html/').status, 308);
  assert.equal(matchingRule(index, '/A.html'), undefined);
});

test('neither address can escape the site, cross a route boundary or inject a header', () => {
  for (const value of [
    'https://example.com',
    '//example.com',
    '/\\example.com',
    '/%5cexample.com',
    '/a/%2e.',
    '/./a',
    '/%2Fexample.com',
    '/%00',
    '/a%0d%0aLocation:',
    '/%',
    '/%FF',
    '/a//b',
    '/a/*',
    '/code/id/x',
    '/assets/_fw/media/x',
    '/%6dedia/x',
    '/page.md',
    '/page.plain.html',
    '/_preview/x',
    '/private/object',
    '/.well-known/foliwake.json',
    '/favicon.ico',
    '/index.json',
    '/news.xml',
    '/__cache-probe',
  ]) {
    assert.equal(redirectPath(value), null, value);
    assert.equal(redirectDestination(value), null, value);
  }
  assert.equal(redirectPath('/a?b'), null);
  assert.equal(redirectPath('/a#b'), null);
  assert.equal(redirectDestination('/a?q=%0D'), null);
  assert.equal(redirectLocation('/end#title', '/old?a=b#unused'), '/end?a=b#title');
  assert.equal(redirectLocation('/end?own#title', '/old?a=b'), '/end?own#title');
  assert.equal(redirectLocation('/end', '/old?\n'), '/end');
});

test('comments never enter the snapshot and multiline fields preserve physical lines', () => {
  const text = 'Source,Comment,Destination\r\n/a,"private\r\nnote",/end\r\n\r\n/b,,/end';
  const bytes = tableBytes(csv(text));
  assert.ok(!Buffer.from(bytes).toString().includes('private'));
  const { rows } = redirectRows(from, parseRawTable(bytes));
  assert.deepEqual(
    rows.map((r) => r.at.row),
    [2, 5],
  );
  assert.equal(rows[1].status, 301);
  const ordinary = readTable(Buffer.from(text), 'csv', [{ column: 'Source', localized: false }]);
  assert.equal(ordinary.rows[1].at, 4);
  assert.throws(() => csv('Source\n/a'), /Destination/);
  assert.throws(() => csv('Source,Destination,Status,Status'), /Status/);
  assert.throws(() => csv(header + '/bad,/end'), /row 2/);
  assert.throws(() => csv(text + '\n/bad,"broken'), /line 6/);
  assert.deepEqual(review(',,\n\n').rules, []);
  assert.equal(review('').accepted, true);
});

test('bad rows refuse the whole table, including normalized duplicates across sources', () => {
  for (const row of ['/b,/b,', '/b,/end,307', '/b,/end,410', '/b,,', '/b,//example.com,', ',/end,']) {
    const result = review('/good,/end,\n' + row);
    assert.equal(result.accepted, false, row);
    assert.deepEqual(result.rules, []);
    assert.equal(result.errors[0].at.row, 3);
  }
  const first = redirectRows(from, csv(header + '/a,/end,'));
  const other = { ...from, source: 'second' };
  const second = redirectRows(other, csv(header + '\n/%61,/end,'));
  const input = { rows: [...first.rows, ...second.rows], errors: [] };
  const { errors } = compileRedirects(input, { pages: new Set(['/end']) });
  assert.equal(errors[0].code, 'REDIRECT_DUPLICATE');
  assert.deepEqual(errors[0].at, { ...other, row: 3 });
  assert.deepEqual(errors[0].related, { ...from, row: 2 });
});

test('pages win, hidden and missing targets are omitted with locations, valid rows remain', () => {
  const result = review('/a,/end,\n/b,/a,\n/c,/nav,\n/d,/lost,', ['/a', '/end', '/nav'], ['/nav']);
  assert.equal(result.accepted, true);
  assert.deepEqual(
    result.rules.map((r) => [r.source, r.destination]),
    [['/b', '/a']],
  );
  assert.deepEqual(
    result.omitted.map((o) => o.at.row),
    [2, 4, 5],
  );
  const remaining = review('/a,/end,\n/a/,/lost,').rules;
  assert.equal(matchingRule(new Map(remaining.map((r) => [r.source, r])), '/a/'), undefined);
});

test('chains stop at pages or 410, cycles through slash aliases and queries refuse the table', () => {
  const result = review('/a,/b?first#intro,302\n/b/,/end?second,\n/c,/d,\n/d,,410');
  assert.equal(result.rules[0].destination, '/end?second#intro');
  assert.equal(result.rules[0].status, 302);
  assert.equal(result.rules[2].status, 410);
  assert.equal(result.rules[2].destination, null);
  assert.equal(result.notes.filter((n) => n.code === 'REDIRECT_CHAIN').length, 2);
  assert.equal(review('/a,/b,\n/b/,/a/?x,').errors[0].code, 'REDIRECT_CYCLE');
  assert.equal(review('/a,/a/,').errors[0].code, 'REDIRECT_CYCLE');
});

test('a long chain is resolved once without recursion', () => {
  const lines = Array.from({ length: 20000 }, (_, i) => '/' + i + ',/' + (i + 1) + ',');
  const result = review(lines.join('\n'), ['/20000']);
  assert.equal(result.rules.length, 20000);
  assert.ok(result.rules.every((rule) => rule.destination === '/20000'));
});
