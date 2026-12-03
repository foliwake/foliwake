// A credential line split in two and placed in the page in reverse order, each half in another
// encoding a reader decodes (character reference, YAML escape, percent escape): the page is refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DriveTree, makeOp, makeServiceAccount, openSession, page, readPage, scanAll } from './helpers.js';

const sa = makeServiceAccount();
const line = sa.key.private_key.split('\n').find((l) => l.length >= 40 && /[+/]/.test(l) && !l.startsWith('-----'));
const [first, second] = [line.slice(0, 20), line.slice(20)];
const entity = (text) => `&#${text.charCodeAt(0)};${text.slice(1)}`;
const yamlEscaped = (text) => `\\x${text.charCodeAt(0).toString(16).padStart(2, '0')}${text.slice(1)}`;
const percent = (text) => text.replace(/\+/g, '%2B').replace(/\//g, '%2F');

const CASES = {
  'character reference, halves reversed in two paragraphs': `${second}\n\n${entity(first)}`,
  'YAML escape, halves reversed in two block fields': [
    '```component', 'name: accordion', 'items:', `  - title: "${second}"`, `    answer: "${yamlEscaped(first)}"`, '```',
  ].join('\n'),
  'percent escape, halves reversed in two paragraphs': `${percent(second)}\n\n${percent(first)}`,
};

for (const [name, body] of Object.entries(CASES)) {
  test(`a key line split across fragments (${name}) is SOURCE_INVALID_OUTPUT`, async () => {
    const tree = new DriveTree({ 'k.md': page('k', 'K', body) });
    const { session, drive } = await openSession({ tree, sa });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const r = await readPage(session, handle, items[0], op);
    assert.equal(r.kind, 'error');
    assert.equal(r.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  });
}
