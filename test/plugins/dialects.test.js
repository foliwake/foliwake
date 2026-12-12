// capabilities.dialects: which authoring dialects a plugin's Markdown can carry. The validator accepts only known
// dialects; the shipped plugins that do not declare blocks-v3 are exactly the ones a site with `authoring:
// blocks-v3` refuses (content/site-code.ts SOURCES_WITHOUT_SECTIONS), so the list cannot drift from the plugins.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateDescriptor } from 'foliwake/plugin-testing';

import { SOURCES_WITHOUT_SECTIONS, sectionsSourceProblem } from '../../dist/content/site-code.js';
import { descriptor as drupal } from '../../plugins/drupal/dist/index.js';
import { descriptor as gitMarkdown } from '../../plugins/git-markdown/dist/index.js';
import { descriptor as googleDocs } from '../../plugins/google-docs/dist/index.js';
import { descriptor as googleDriveMarkdown } from '../../plugins/google-drive-markdown/dist/index.js';

const SHIPPED = [drupal, gitMarkdown, googleDocs, googleDriveMarkdown];

test('capabilities.dialects: distinct known dialects only', () => {
  const withDialects = (dialects) => validateDescriptor({ ...googleDriveMarkdown, capabilities: { ...googleDriveMarkdown.capabilities, dialects } });
  assert.equal(withDialects(['blocks-v3']).ok, true);
  assert.deepEqual(withDialects(['blocks-v3']).value.capabilities.dialects, ['blocks-v3']);
  for (const wrong of [['blocks-v9'], ['blocks-v3', 'blocks-v3'], 'blocks-v3', [1]]) assert.equal(withDialects(wrong).ok, false, JSON.stringify(wrong));
});

test('the plugins a blocks-v3 site refuses are exactly the shipped ones without the blocks-v3 dialect', () => {
  const without = SHIPPED.filter((d) => !(d.capabilities.dialects ?? []).includes('blocks-v3')).map((d) => d.id);
  assert.deepEqual([...without].sort(), [...SOURCES_WITHOUT_SECTIONS].sort());
  assert.equal(sectionsSourceProblem('blocks-v3', ['google-drive-markdown', 'git-markdown']), null);
  assert.match(sectionsSourceProblem('blocks-v3', ['google-docs']), /google-docs/);
});
