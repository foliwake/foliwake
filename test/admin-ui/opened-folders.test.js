// The folders a person opened stay open over a new preview (admin-ui/src/screens/pages/opened-folders.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { allFolders, openedAgain, untouched, withToggled } = await importSource('screens/pages/opened-folders.ts');

const arrived = new Set(['/changed', '/lessons']);

test('untouched: the folders that need attention are open', () => {
  assert.deepEqual([...openedAgain(untouched, arrived)], ['/changed', '/lessons']);
});

test('a folder opened or closed by hand stays so', () => {
  const opened = withToggled(withToggled(untouched, '/help', true), '/lessons', false);
  assert.deepEqual([...openedAgain(opened, arrived)], ['/changed', '/help']);
});

test('«Collapse all» holds for folders that arrive later; one opened since is open', () => {
  assert.deepEqual([...openedAgain(allFolders('closed'), arrived)], []);
  assert.deepEqual([...openedAgain(withToggled(allFolders('closed'), '/help', true), arrived)], ['/help']);
});

test('«Expand all», then one closed: all that is known but that one', () => {
  assert.deepEqual([...openedAgain(withToggled(allFolders('open'), '/changed', false), arrived)], ['/lessons']);
});
