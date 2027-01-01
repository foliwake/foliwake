// The mark of a closed block, `{access=club.read}` at the end of its opening line: what is read as one, and that every
// mark that is not read stops the page. What a page with good marks becomes: test/content/page-versions.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { blockOpenerOf } from '../../dist/content/block-opener.js';
import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';
import { variantOf } from '../../plugins/google-docs/dist/blocks/block-variants.js';
import { CLUB_PACK, READERS, block, compiled, found } from './closed-blocks-pack.js';

const CLOSED = block(':::explanation {access=club.read}', 'Secret.');

/** The page is refused with this code at this place (of its body); returns that diagnostic. */
async function refused(body, code, place, options = {}) {
  const page = await compiled(body, options);
  assert.equal(page.body, null, body);
  assert.ok(found(page, options.front).includes(`${code} @${place}`), `${body}\n${JSON.stringify(page.diagnostics)}`);
  return page.diagnostics.find((d) => d.code === code);
}

test('an opening line gives its name, its word and its mark', () => {
  assert.deepEqual(blockOpenerOf(':::note'), { name: 'note', word: '', mark: null });
  assert.deepEqual(blockOpenerOf(':::note \t wide '), { name: 'note', word: 'wide', mark: null });
  const marked = { name: 'note', word: 'wide', mark: '{access=club.read}' };
  assert.deepEqual(blockOpenerOf(':::note wide {access=club.read}  '), marked);
  assert.deepEqual(blockOpenerOf(':::note {access'), { name: 'note', word: '', mark: '{access' });
  assert.deepEqual(blockOpenerOf(':::note {other}'), { name: 'note', word: '{other}', mark: null });
  for (const line of [':::', '::::note', ':::note a b', ':::note a b {access=x}', ':::note{access=x}', '::: note']) {
    assert.equal(blockOpenerOf(line), null, line);
  }
});

test('a mark that cannot be read stops the page and shows the line as it should be', async () => {
  for (const [opener, repaired] of [
    [':::note {access=club.read', ':::note {access=club.read}'],
    [':::note{access=club.read}', ':::note {access=club.read}'],
    [':::note {access=}', ':::note {access=club.read}'],
    [':::note {access}', ':::note {access=club.read}'],
    [':::note {access=club.read!}', ':::note {access=!club.read}'],
    [':::note {!access=club.read}', ':::note {access=!club.read}'],
    [':::note {access = club.read}', ':::note {access=club.read}'],
    [':::note {access=club.read} wide', ':::note {access=club.read}'],
    [':::note wide {access=club.read} {access=club.read}', ':::note wide {access=club.read}'],
    [':::note wide {acess=club.read}', ':::note wide {access=club.read}'],
    [':::note {acess=club.read}', ':::note {access=club.read}'],
    [':::note{acess=club.read}', ':::note {access=club.read}'],
    [':::note {club.read}', ':::note {access=club.read}'],
    [':::note access=club.read', ':::note {access=club.read}'],
    [':::note wide access=club.read', ':::note wide {access=club.read}'],
    [':::note wide access=!club.read', ':::note wide {access=!club.read}'],
    [':::note wide access = club.read', ':::note wide {access=club.read}'],
    ['::: note {access=club.read}', ':::note {access=club.read}'],
    ['::::note {access=club.read}', ':::note {access=club.read}'],
    [':::anything {scene}', ':::anything {access=club.read}'],
  ]) {
    const { fix, message } = await refused(block(opener, 'Secret.'), 'ACCESS_MARK_INVALID', '1:1');
    assert.ok(fix.includes(`Write \`${repaired}\` at the start of a line`), `${opener}\n${fix}`);
    assert.match(fix, /a blank line before and after/);
    assert.ok(message.includes(opener), message);
  }
});

test('a mark on a line that opens no block stops the page: its content would be shown to everybody', async () => {
  for (const [body, place] of [
    [':::explanation {access=club.read}\nSecret.\n:::', '1:1'],
    ['Before\n:::explanation {access=club.read}\n\nSecret.\n\n:::', '2:1'],
    [' :::explanation {access=club.read}\n\nSecret.\n\n:::', '1:2'],
    ['> :::explanation {access=club.read}\n>\n> Secret.\n>\n> :::', '1:3'],
    ['- :::explanation {access=club.read}\n\n  Secret.\n\n  :::', '1:3'],
    ['1. a\n2. :::explanation {access=club.read}\n\n   Secret.', '2:4'],
    [':::explanation {access=club.read}\n---\n\nSecret.\n\n:::', '1:1'],
    [':::explanation {access=club.read}\n:--\nSecret.', '1:1'],
  ]) {
    const { fix } = await refused(body, 'ACCESS_MARK_UNREAD', place);
    assert.match(fix, /`:::explanation \{access=club\.read\}`/);
    const { diagnostics } = await compiled(body);
    assert.ok(!diagnostics.some((d) => d.code === 'MARKDOWN_BLOCK_AS_TEXT' && d.component === 'explanation'), body);
  }
});

/** The page shows each of these as text, `shown.length` marks in all. */
async function assertShown(shown, readers) {
  const page = await compiled(shown.join('\n\n'), { readers });
  assert.deepEqual(found(page), [], JSON.stringify(page.diagnostics));
  assert.equal(page.body.match(/\{access=club\.read\}/g).length, shown.length);
}

test('a closed fence, inline code and a backslash show a mark as text', async () => {
  const shown = [
    '```\n:::note {access=club.read}\n```',
    '~~~~md\n:::note {access=club.read}\n~~~\n~~~~~',
    '- item\n\n  ```\n  :::note {access=club.read}\n  ```',
    '> ```\n> :::note {access=club.read}\n> ```',
    '\\:::note \\{access=club.read}',
    'Write \\{access=club.read} after the name.',
    '`:::note {access=club.read}`',
  ];
  for (const readers of [READERS, null]) await assertShown(shown, readers);
  // The right alone is a word as any other, and a heading may have an anchor of that name.
  const words = await compiled('The right is club.read, and access: for members.\n\n## Read {#read}', {
    readers: { right: 'read' },
  });
  assert.deepEqual(found(words), []);
});

test('without `readers` a mark is text wherever no opening line is read', async () => {
  const shown = [
    '    :::note {access=club.read}',
    '`a\n:::note {access=club.read} b`',
    '\\:::note {access=club.read}',
    'Write {access=club.read} after the name.',
    '```\n:::note {access=club.read}',
  ];
  await assertShown(shown, null);
});

test('the right must be the one of the site', async () => {
  const { message, fix } = await refused(
    block(':::note wide {access=!club.gold}', 'A.'),
    'ACCESS_RIGHT_UNKNOWN',
    '1:1',
  );
  assert.match(message, /`club\.gold` is not the right of this site, which is `club\.read`/);
  assert.match(fix, /`:::note wide \{access=!club\.read\}`/);
});

test('without `readers` in the site code a mark stops the page, in a preview too', async () => {
  for (const soft of [false, true]) {
    const { fix } = await refused(CLOSED, 'ACCESS_NOT_CONFIGURED', '1:1', { readers: null, soft });
    assert.match(fix, /Release code with `readers.*first.*`migration prepare`/);
  }
  await refused(':::note{access=x}', 'ACCESS_NOT_CONFIGURED', '1:1', { readers: null });
});

test('without `readers` every other word keeps its meaning; `{access…}` at the end is reserved', async () => {
  const other = await compiled(block(':::anything {scene=a}', 'Text.'), { readers: null });
  assert.deepEqual(found(other), []);
  assert.match(other.body, /data-argument="\{scene=a\}"/);
  await refused(block(':::anything {accessory}', 'Text.'), 'ACCESS_NOT_CONFIGURED', '1:1', { readers: null });
  // Only a word that begins with it: an argument that has it inside is the word it always was.
  const inside = await compiled(block(':::anything scene{accessory}', 'Text.'), { readers: null });
  assert.deepEqual(found(inside), []);
  assert.match(inside.body, /data-argument="scene\{accessory\}"/);
  // With `readers` nothing that looks like a mark passes as a word.
  await refused(block(':::anything scene{accessory}', 'Text.'), 'ACCESS_MARK_INVALID', '1:1');
});

test('only blocks of blocks-v3 pages are closed', async () => {
  for (const front of ['', 'authoring: blocks-v1\n', 'authoring: blocks-v2\n']) {
    const { message } = await refused(CLOSED, 'ACCESS_UNSUPPORTED', '1:1', { front });
    assert.match(message, /blocks-v3/);
  }
  const byDefault = await compiled(CLOSED, { front: '', authoringDefault: 'blocks-v3' });
  assert.ok(!byDefault.diagnostics.some(({ message }) => /pages with/.test(message)));
});

test('a section, the front matter and a component fence take no mark', async () => {
  const section = block(':::section-metadata {access=club.read}', 'style: dark');
  await refused(`${section}\n\nText.`, 'ACCESS_UNSUPPORTED', '1:1');
  await refused(
    `${block(':::section-metadata', 'style: dark\naccess: club.read')}\n\nText.`,
    'ACCESS_UNSUPPORTED',
    '3:1',
  );
  const front = 'authoring: blocks-v3\naccess: club.read\n';
  const page = await compiled('Text.', { front });
  assert.deepEqual(
    page.diagnostics.map(({ code, field }) => [code, field]),
    [['ACCESS_UNSUPPORTED', 'access']],
  );
  assert.deepEqual(found(await compiled('Text.', { front, readers: null }), front), []);
  const fence = await compiled('```component {access=club.read}\nname: hero\n```');
  const { fix } = fence.diagnostics.find(({ code }) => code === 'COMPONENT_FENCE_INFO');
  assert.match(fix, /cannot be closed/);
});

test('a page with nothing but inverse marks closes nothing, and is refused', async () => {
  const { fix } = await refused(block(':::invite {access=!club.read}', 'Join.'), 'ACCESS_ONLY_INVERSE', '1:1');
  assert.match(fix, /`\{access=club\.read\}`/);
});

test('every mark of a page is told, each at its line', async () => {
  const body = `${block(':::note{access=x}', 'A.')}\n\n${block(':::note {access=club.gold}', 'B.')}`;
  const page = await compiled(body);
  const told = found(page).filter((each) => each.startsWith('ACCESS_'));
  assert.deepEqual(told, ['ACCESS_MARK_INVALID @1:1', 'ACCESS_RIGHT_UNKNOWN @7:1']);
});

test('a page with a mark does not move to Google Docs, and a block there takes none', () => {
  const lesson = `# T\n\n${CLOSED}\n\nGlued\n:::note {access=club.read}\n`;
  const { problems } = lessonDocument(lesson, CLUB_PACK, 'en');
  const told = problems.filter((problem) => problem.includes('closed block'));
  assert.deepEqual(
    told.map((problem) => problem.split(':')[0]),
    ['line 3', 'line 10'],
  );
  assert.ok(
    !lessonDocument('# T\n\n:::note\n\nA.\n\n:::\n', CLUB_PACK, 'en').problems.some((p) => p.includes('closed')),
  );

  const errors = [];
  const ctx = { issues: { error: (at, message, fix) => errors.push({ message, fix }) } };
  const definition = { name: 'anything', argument: { name: 'scene' }, variants: null };
  assert.equal(variantOf(ctx, definition, '{access=club.read}', {}), null);
  assert.equal(variantOf(ctx, definition, 'wide {access=club.read}', {}), null);
  assert.equal(errors.length, 2);
  assert.match(errors[0].fix, /keep the page in Markdown/);
  assert.equal(variantOf(ctx, definition, 'shore', {}), 'shore');
  assert.equal(variantOf(ctx, definition, 'scene{accessory}', {}), 'scene{accessory}');
  assert.equal(errors.length, 2);
});
