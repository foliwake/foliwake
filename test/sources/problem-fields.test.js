// A loader problem about a source as its form field shows it (src/sources/problem-fields.ts sourceFieldText):
// plain words with the remedy, never the machine code or the list index, and one text per overlapping source.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceFieldText } from '../../dist/sources/problem-fields.js';

const overlap = (paths, whole = '') =>
  `SOURCE_OWNERSHIP_OVERLAP: sources "content" (/) and "demo-git" (${paths}) both own the same pages${whole}`;
const wholeSite = '; "content" owns the whole site ("/"), so narrow it first (e.g. "=/" plus explicit prefixes)';

test('an overlap with a whole-site source says which source to narrow, without the code', () => {
  const text = sourceFieldText(overlap('/articles', wholeSite));
  assert.equal(
    text,
    'Source "content" owns the whole site (/). Narrow "content" first, for example to "=/" plus its own paths.',
  );
  assert.doesNotMatch(text, /SOURCE_/);
  // Two overlapping paths of the same source give the same text, which the field shows once.
  assert.equal(sourceFieldText(overlap('/es', wholeSite)), text);
});

test('an overlap of two prefixes names the other source and its paths', () => {
  const message = 'SOURCE_OWNERSHIP_OVERLAP: sources "help" (/help) and "guides" (/help/ge) both own the same pages';
  assert.equal(
    sourceFieldText(message),
    'Source "help" already owns /help. Paths of different sources must not overlap.',
  );
});

test('the edited source owning the whole site is told to narrow itself', () => {
  const message =
    'SOURCE_OWNERSHIP_OVERLAP: sources "blog" (/blog) and "everything" (/) both own the same pages; "everything" owns the whole site ("/"), so narrow it first';
  assert.match(sourceFieldText(message), /^This source owns the whole site \(\/\), which overlaps source "blog"\./);
});

test('other source problems lose only their code and list index', () => {
  const message = 'SOURCE_CONFIG_INVALID: sources[1] (docs): "owns" must be a normalized page path';
  assert.equal(sourceFieldText(message), '"owns" must be a normalized page path');
});
