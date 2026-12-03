// The author view banner: the head and the count over the page; the problems list opens on demand.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import '../isolate-ledger.js';

import { viewBanner } from '../../dist/core/authors/banner.js';

const FACTS = { title: null, revision: 'version:51', code: 'cd_eb1cdc6a0e69aa', provisional: false };
const WARNING = {
  severity: 'warning',
  code: 'CONTENT_IMAGE_ALT_MISSING',
  message: 'No alt.',
  line: 3,
  where: null,
  fix: null,
};
const ERROR = {
  severity: 'error',
  code: 'SOURCE_UNSUPPORTED',
  message: 'Bad row.',
  line: null,
  where: 'row 3',
  fix: 'Fix it.',
};
const COUNT = /<details data-foliwake-view-details><summary[^>]*><span>0 error\(s\), 2 warning\(s\)\.<\/span>/;
const RED_COUNT = /<summary[^>]*><span style="color:#ffb4a9;font-weight:600">1 error\(s\), 1 warning\(s\)\.<\/span>/;

describe('author view banner', () => {
  test('no problems: the count in the head, nothing to open', () => {
    const html = viewBanner({ ...FACTS, diagnostics: [] });
    assert.match(html, /No problems found\./);
    assert.doesNotMatch(html, /<details/);
    assert.match(html, /Not checked in this view/);
  });

  test('problems: the list is inside a closed <details>, the count is its summary', () => {
    const html = viewBanner({ ...FACTS, diagnostics: [WARNING, WARNING] });
    assert.match(html, COUNT);
    assert.doesNotMatch(html, /<details[^>]* open/);
    assert.match(html, /<details[\s\S]*<ul[\s\S]*CONTENT_IMAGE_ALT_MISSING[\s\S]*<\/ul>[\s\S]*<\/details>/);
  });

  test('an error makes the count red, so a closed list cannot hide it', () => {
    const html = viewBanner({ ...FACTS, diagnostics: [ERROR, WARNING] });
    assert.match(html, RED_COUNT);
    assert.match(html, /SOURCE_UNSUPPORTED[\s\S]*row 3[\s\S]*Fix it\./);
  });
});
