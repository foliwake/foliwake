// Pointer files (file-layer §4, slice 4d): the format (canonical JSON, exactly four fields, at most 1 KiB) and how
// `page check` resolves a data link through `<file>.ptr` without a store: the pointer alone is accepted; a real file
// beside it is used only when its size and SHA-256 match (CONTENT_POINTER_MISMATCH otherwise); its type must be the
// format's; its size is held to the kind's limit on the site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { parsePointer, pointerBytes } from '../../dist/files/pointer.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { buildPage, pageText } from '../content/data-helpers.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(997, 7)]);
const POINTER = { sha256: sha(MP3), bytes: MP3.length, type: 'audio/mpeg' };
const PAGE = pageText('[Listen](./audio/talk.mp3)');
const DATA = resolveDataSettings({ files: {} });

const codesOf = (page) => page.diagnostics.map((diagnostic) => diagnostic.code);

test('a pointer is canonical JSON with one trailing newline, and reads back as written', () => {
  const bytes = pointerBytes(POINTER);
  const text = bytes.toString('utf8');
  assert.equal(text, `{"bytes":1000,"schema":"foliwake-pointer/1","sha256":"${POINTER.sha256}","type":"audio/mpeg"}\n`);
  assert.deepEqual(parsePointer(bytes, 'a.mp3.ptr'), { ok: true, pointer: POINTER });
});

test('a pointer with another field, schema, hash, size or over 1 KiB is refused', () => {
  const record = { schema: 'foliwake-pointer/1', ...POINTER };
  const cases = [
    { ...record, pointer: true },
    { ...record, schema: 'foliwake-pointer/2' },
    { ...record, sha256: 'ABC' },
    { ...record, bytes: 0 },
    { ...record, type: '' },
    { ...record, type: 'x'.repeat(1100) },
  ];
  for (const value of cases) {
    const parsed = parsePointer(Buffer.from(JSON.stringify(value)), 'a.mp3.ptr');
    assert.equal(parsed.ok, false, JSON.stringify(value).slice(0, 120));
    assert.equal(parsed.code, 'CONTENT_POINTER_INVALID');
  }
  assert.equal(parsePointer(Buffer.from('not json'), 'a.mp3.ptr').ok, false);
});

test('only the canonical bytes are a pointer: order, spacing, duplicate keys and the newline matter', () => {
  const canonical = pointerBytes(POINTER).toString('utf8');
  const record = { schema: 'foliwake-pointer/1', ...POINTER };
  const variants = [
    canonical.trimEnd(),
    `${canonical.trimEnd()}\n\n`,
    `${JSON.stringify(record)}\n`,
    `${JSON.stringify(record, null, 2)}\n`,
    canonical.replace('{"bytes":1000,', '{"bytes":1,"bytes":1000,'),
  ];
  for (const text of variants) {
    const parsed = parsePointer(Buffer.from(text), 'a.mp3.ptr');
    assert.equal(parsed.ok, false, JSON.stringify(text));
    assert.equal(parsed.code, 'CONTENT_POINTER_INVALID');
  }
});

test('page check: a pointer alone is accepted; the page data says so and the link is the dev address', async () => {
  const page = await buildPage({ 'p.md': PAGE, 'audio/talk.mp3.ptr': pointerBytes(POINTER) }, { data: DATA });
  assert.deepEqual(codesOf(page), []);
  assert.deepEqual(page.data['audio/talk.mp3'], {
    url: '/media/audio/talk.mp3',
    kind: 'audio',
    type: 'audio/mpeg',
    bytes: 1000,
    companions: [],
    pointer: true,
  });
});

test('page check: a real file beside the pointer is used only when it is the pointed blob', async () => {
  const same = await buildPage(
    { 'p.md': PAGE, 'audio/talk.mp3': MP3, 'audio/talk.mp3.ptr': pointerBytes(POINTER) },
    { data: DATA },
  );
  assert.deepEqual(codesOf(same), []);
  const edited = Buffer.from(MP3);
  edited[500] = 1;
  const other = await buildPage(
    { 'p.md': PAGE, 'audio/talk.mp3': edited, 'audio/talk.mp3.ptr': pointerBytes(POINTER) },
    { data: DATA },
  );
  assert.deepEqual(codesOf(other), ['CONTENT_POINTER_MISMATCH']);
});

test('page check: a pointer of another type, or over the kind limit of the site, is refused', async () => {
  const wrongType = pointerBytes({ ...POINTER, type: 'audio/mp3' });
  const typed = await buildPage({ 'p.md': PAGE, 'audio/talk.mp3.ptr': wrongType }, { data: DATA });
  assert.deepEqual(codesOf(typed), ['CONTENT_POINTER_INVALID']);
  const huge = pointerBytes({ ...POINTER, bytes: 21 * 1024 * 1024 });
  const large = await buildPage({ 'p.md': PAGE, 'audio/talk.mp3.ptr': huge }, { data: DATA });
  assert.deepEqual(codesOf(large), ['CONTENT_DATA_TOO_LARGE']);
  const raised = resolveDataSettings({ files: { limits: { audio: { maxBytes: 100 * 1024 * 1024 } } } });
  const allowed = await buildPage({ 'p.md': PAGE, 'audio/talk.mp3.ptr': huge }, { data: raised });
  assert.deepEqual(codesOf(allowed), []);
});
