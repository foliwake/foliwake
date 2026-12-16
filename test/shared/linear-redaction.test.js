// Messages that quote author or upstream text are redacted in linear time: 100 000 characters of
// `a.a.a…`, page paths or blanks cannot block the event loop. The rewritten scans give exactly what the
// old patterns gave on ordinary text (the old implementations are kept below as the reference).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';

import { htmlToText } from '../../dist/admin/compare.js';
import { describeError } from '../../dist/admin/job-messages.js';
import { IMAGE_NAME, problemOf } from '../../dist/shared/problems.js';
import { withoutAbsolutePaths, withoutPaths, withoutServerPaths } from '../../dist/shared/without-paths.js';
import { SourceError } from '../../dist/sources/config.js';
import { SecretSet, createRedactor } from '../../dist/sources/secrets.js';
import { LONG, fast, matchOf, randomTexts } from '../helpers/linear-time.js';

const OLD_IMAGE_NAME = /[^\s"'`()<>]*\.(?:png|jpe?g|gif|webp|avif|svg)\b/i;
const OLD_NOTHING_CHANGED = /\s*(?:nothing (?:was|is) changed|nothing public changed|nothing was published[^.]*)\.?/gi;

// The old withoutPaths and withoutAbsolutePaths, without the known directories (none are given below).
const OLD_URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'`()<>]+@/gi;
const OLD_POSIX_PATH = /(^|[\s"'`(=,;[{<])(\/(?!\/)[^\s"'`()<>]+)/g;
const OLD_WINDOWS_PATH = /(^|[\s"'`(=,;[{<])([A-Za-z]:[\\/][^\s"'`()<>]*)/g;
const OLD_FILE_URL = /\bfile:\/\/[^\s"'`()<>]*/gi;
const OLD_ROOTS = new Set(['Users', 'home', 'srv', 'tmp']);
const OLD_PAGE_PATH_BEFORE = /(?:\bpaths?|\bowns(?:\s+\/[^\s,()]*,)*)\s+$/i;
const OLD_ANY_URL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`()<>]*)/gi;
const oldScrubbed = (full) => `<path>/${full.split(/[\\/]/).filter(Boolean).at(-1) ?? ''}`;

function oldWithoutPaths(message) {
  let out = message.replace(OLD_URL_USERINFO, '$1***@');
  out = out.replace(OLD_FILE_URL, (url) => `file://${oldScrubbed(url.slice('file://'.length))}`);
  out = out.replace(OLD_WINDOWS_PATH, (_m, lead, full) => `${lead}${oldScrubbed(full)}`);
  return out.replace(OLD_POSIX_PATH, (match, lead, full, offset, whole) => {
    const before = whole.slice(0, offset + lead.length);
    if (!OLD_ROOTS.has(full.split('/')[1] ?? '') && OLD_PAGE_PATH_BEFORE.test(before)) return match;
    return `${lead}${oldScrubbed(full)}`;
  });
}

const oldUrlParts = (message) => message.split(OLD_ANY_URL);
const oldRedact = (text) => text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@');

const SCHEME_ALPHABET = [
  'a',
  'B',
  '1',
  '_',
  '.',
  '+',
  '-',
  ':',
  '//',
  '://',
  'http',
  'u:p@',
  '@',
  ' ',
  '/',
  '"',
  '(x)',
  'file:',
];
const PATH_ALPHABET = [
  '/srv',
  '/Users',
  '/docs',
  '/a',
  ' ',
  '\n',
  'path',
  'paths',
  'Path',
  'owns',
  'xowns',
  ',',
  '(',
  'C:\\',
  'x',
  '"',
  '://',
  'u@',
];
// Texts in which the home and temp directories cannot occur (the old reference does not replace them).
const free = (text) => !text.includes(os.homedir()) && !text.includes(os.tmpdir());

const SCHEME_ATTACKS = [
  'a.'.repeat(LONG / 2),
  `${'a.'.repeat(LONG / 2)}://x`,
  `${'a+'.repeat(LONG / 2)}://${'u'.repeat(LONG)}`,
];
const PATH_ATTACKS = [
  '/a '.repeat(LONG / 3),
  'path /a '.repeat(LONG / 8),
  `owns ${'/a, '.repeat(LONG / 4)}x`,
  'owns /a,'.repeat(LONG / 8),
  `${' '.repeat(LONG)}x`,
  'EIO: '.repeat(LONG / 5),
  'EIO: i/o error, read. '.repeat(LONG / 22),
  'EOF: '.repeat(LONG / 5),
  "EIO: x, open '/a b".repeat(LONG / 18),
  "EIO: x, copyfile '/a' -> '".repeat(LONG / 26),
];

test('the dashboard and core path rules are linear on hostile messages', () => {
  for (const text of [...SCHEME_ATTACKS, ...PATH_ATTACKS]) {
    fast(`withoutPaths ${JSON.stringify(text.slice(0, 12))}`, () => withoutPaths(text));
    fast(`withoutAbsolutePaths ${JSON.stringify(text.slice(0, 12))}`, () => withoutAbsolutePaths(text));
    fast(`withoutServerPaths ${JSON.stringify(text.slice(0, 12))}`, () => withoutServerPaths(text, []));
  }
});

test('the dashboard path rule changes what it changed before', () => {
  for (const text of randomTexts([...SCHEME_ALPHABET, ...PATH_ALPHABET], { count: 5000 }).filter(free)) {
    assert.equal(withoutPaths(text), oldWithoutPaths(text), JSON.stringify(text));
  }
  assert.equal(withoutPaths('owns /docs/, /guides/ and /srv/x'), 'owns /docs/, /guides/ and <path>/x');
});

test('core path rule: the URLs it keeps are the ones the old pattern found', () => {
  for (const text of randomTexts(SCHEME_ALPHABET, { count: 5000 }).filter(free)) {
    const urls = oldUrlParts(text).filter((_part, i) => i % 2 === 1);
    const kept = withoutAbsolutePaths(text);
    for (const url of urls)
      if (!/^file:/i.test(url) && !url.includes('@')) assert.ok(kept.includes(url), JSON.stringify(text));
  }
  assert.equal(withoutAbsolutePaths('see x.https://u:p@h/a and /srv/x'), 'see x.https://***@h/a and <path>');
});

test('credential redaction is linear and redacts what it redacted before', () => {
  const redactor = createRedactor(['secret-value']);
  const set = new SecretSet(['secret-value']);
  for (const text of SCHEME_ATTACKS) {
    fast('createRedactor', () => redactor(text));
    fast('SecretSet.redact', () => set.redact(text));
  }
  for (const text of randomTexts(SCHEME_ALPHABET, { count: 5000 })) {
    assert.equal(redactor(text), oldRedact(text), JSON.stringify(text));
    assert.equal(set.redact(text), oldRedact(text), JSON.stringify(text));
  }
});

test('a missing picture is named in linear time, as before', () => {
  for (const message of ['x'.repeat(LONG), `${'a.'.repeat(LONG / 2)}`, `${'x'.repeat(LONG)}.png`]) {
    fast('image name', () =>
      problemOf({ code: 'CONTENT_IMAGE_NOT_FOUND', severity: 'error', file: 'a.md', line: 1, message }),
    );
  }
  for (const text of randomTexts(['a', '.', '.png', '.jpeg', '.svgz', 'x', ' ', '"', '(', '/', '.GIF'])) {
    assert.deepEqual(matchOf(IMAGE_NAME, text), matchOf(OLD_IMAGE_NAME, text), JSON.stringify(text));
  }
});

test('"nothing was changed" is dropped from a committed job message in linear time, as before', () => {
  const job = { id: 'j1', site: 's1', kind: 'publish' };
  const error = new SourceError('SOURCE_UNAVAILABLE', `${' '.repeat(LONG)}x`);
  fast('nothing changed', () => describeError(error, job, null, { committed: true }));
  for (const text of randomTexts([
    ' ',
    '\n',
    'x',
    '.',
    'nothing was changed',
    'Nothing is changed',
    'nothing was published',
    ' a',
  ])) {
    const committed = describeError(new SourceError('SOURCE_UNAVAILABLE', text), job, null, { committed: true });
    assert.equal(committed.message, text.replace(OLD_NOTHING_CHANGED, ''), JSON.stringify(text));
  }
});

test('the compare view reads a paragraph of many line breaks in linear time', () => {
  const html = `<p>a${'<br>'.repeat(LONG / 4)}b</p>`;
  assert.equal(
    fast('compare text', () => htmlToText(html)),
    `a${'\n'.repeat(LONG / 4)}b`,
  );
  assert.equal(htmlToText('<p><br>a<br></p><p>b</p>'), 'a\n\nb');
});
