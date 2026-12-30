// What a preview warns of, by file and line, in core's answers: the client that `foliwake preview` is in a linked
// folder shows the diagnostics of the result, and has no other place to learn that a block was shown as text.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { intentOutcome } from '../../dist/core/operations/verdict.js';
import { page } from '../catalog/asset-site.js';
import { cliModule } from '../helpers/cli-package.js';
import { mediaSites } from './media-site.js';

const T = { timeout: 180_000 };
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};
const SHOWN_AS_TEXT = ['MARKDOWN_BLOCK_AS_TEXT', 'warning', 'odd.md', 9];

let t;
let core;
const wait = async (operation) => {
  const done = await core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 });
  assert.equal(done.state, 'succeeded', JSON.stringify([done.error, done.result]));
  return done;
};
const status = () => core.sites.status({ site: 'a' });

async function push(pages) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body)).toString('base64'),
  }));
  const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
  await wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
}

const found = ({ diagnostics }) => diagnostics.map(({ code, severity, file, line }) => [code, severity, file, line]);

before(async () => {
  t = await mediaSites({ ids: ['a'], sources: [SOURCE] });
  core = t.operator;
  await push({ home: 'Hello.', odd: ':::note\n\nText.\n\n:::' });
});
after(() => t?.close());

test('a preview that succeeds gives its warnings as diagnostics, which the command line lists', T, async () => {
  for (const pages of [null, ['odd']]) {
    const preview = (await status()).preview?.site_release ?? null;
    const done = await wait(await core.channels.preview({ site: 'a', pages, expect: { preview } }));
    assert.deepEqual(found(done.result), [SHOWN_AS_TEXT]);
    assert.match(done.result.diagnostics[0].fix, /`authoring: blocks-v3`/);
    assert.deepEqual(done.result.warnings, [], 'told once');
    const { operationProblems, operationProblemLines } = await cliModule('render/operation-problems.js');
    assert.deepEqual(
      operationProblems(done).map(({ code, line }) => [code, line]),
      [['MARKDOWN_BLOCK_AS_TEXT', 9]],
    );
    assert.match(operationProblemLines(done).join('\n'), /odd\.md[^]*line 9: `:::note` is shown as text/);
  }
});

test('the preview of a migration gives them too', T, async () => {
  const code = (await status()).live.code_release;
  const result = await core.migration.prepare({ site: 'a', code, add: ['home', 'odd'] });
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.deepEqual(found(result), [SHOWN_AS_TEXT]);
});

test('a preview settled by recovery says that its warnings were not kept; nothing else claims a loss', () => {
  const intent = { operation_id: 'op', channel: 'preview', state: 'done', snapshot: [{ page_id: 'odd' }] };
  const warningsOf = (more) => intentOutcome({ ...intent, ...more }, (text) => text).result.warnings;
  assert.match(warningsOf({}).join(), /was not kept: `page check` tells it/);
  for (const more of [{ snapshot: [] }, { channel: 'live' }, { state: 'failed' }])
    assert.deepEqual(warningsOf(more), []);
});
