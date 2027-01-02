// A lookup in site code (docs/contracts/structured-content.md §3.5): its address follows the rules of a query index, and
// no index of query.yaml stands there.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { configFileProblems } from '../../dist/publish/code-config-checks.js';
import { codeReleaseRecord } from '../../dist/publish/code-record.js';
import { lookupWarnings } from '../../dist/publish/lookup-warnings.js';

const T = { timeout: 30_000 };

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true, localized: true },
  ],
};

const collection = (target) => ({
  schema: 'foliwake-collection/1',
  model: 'recipe',
  from: { path: 'data/recipes.json' },
  rows: { acknowledge: 'every row of recipes is public' },
  outputs: [{ format: 'lookup', target, fields: ['title'], languages: ['en'], defaultLanguage: 'en' }],
});

function filesOf(target, index = null) {
  const files = new Map([
    ['models/recipe.json', Buffer.from(JSON.stringify(MODEL))],
    ['collections/recipes.json', Buffer.from(JSON.stringify(collection(target)))],
  ]);
  const query = `version: 1\nindices:\n  all:\n    include: ["/**"]\n    target: ${index}\n    properties: [title]\n`;
  if (index !== null) files.set('query.yaml', Buffer.from(query));
  return files;
}

test('the address of a lookup follows the rules of an index', T, () => {
  assert.deepEqual(configFileProblems(filesOf('/data/recipes')), []);
  assert.deepEqual(configFileProblems(filesOf('/data/recipes', '/data/pages.json')), []);
  const [reserved] = configFileProblems(filesOf('/media/recipes'));
  assert.match(reserved, /^COLLECTION_CONFIG_INVALID: collections\/recipes\.json: the lookup \/media\/recipes /);
  const [records] = configFileProblems(filesOf('/code'));
  assert.match(records, /the lookup \/code is under the reserved prefix \/code/, 'its records would be code files');
});

test('an index at the address of a lookup, or among its records, refuses the code', T, () => {
  for (const index of ['/data/recipes.json', '/data/recipes/all.json']) {
    const problems = configFileProblems(filesOf('/data/recipes', index));
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], new RegExp(`has the address of the index ${index} of query\\.yaml`));
  }
});

test('code with a lookup is told that nothing publishes it yet', T, () => {
  const [warning, ...more] = lookupWarnings(filesOf('/data/recipes'));
  assert.equal(warning.code, 'LOOKUP_NOT_PUBLISHED');
  assert.equal(warning.file, 'collections/recipes.json');
  assert.equal(more.length, 0);
  assert.deepEqual(lookupWarnings(new Map()), []);
});

test('the record of a code release says that it has a lookup; one without keeps its members', T, () => {
  const files = filesOf('/data/recipes');
  assert.equal(codeReleaseRecord(files, 2, {}).lookups, true);
  files.delete('collections/recipes.json');
  assert.ok(!('lookups' in codeReleaseRecord(files, 2, {})));
});
