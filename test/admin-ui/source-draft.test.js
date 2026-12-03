// The draft of a content source and the raw entry saved from it (admin-ui/src/screens/sources/source-draft.ts):
// the operator-only key is never sent, empty values are dropped, and keys the file did not have stay absent.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { draftFrom, newDraft, toRawSource } = await importSource('screens/sources/source-draft.ts');

const plugin = {
  configSchema: {
    type: 'object',
    properties: { folder: { type: 'string' }, note: { type: 'string' } },
    required: ['folder'],
  },
};
const view = {
  id: 'docs',
  plugin: 'local-markdown',
  owns: ['/docs'],
  enabled: true,
  settings: { folder: 'content' },
  credentials: { token: { env: 'VIEW_TOKEN', status: 'set' } },
};

describe('source draft', () => {
  test('a draft takes the file entry first and the resolved view otherwise', () => {
    assert.deepEqual(draftFrom(view, undefined), {
      id: 'docs',
      plugin: 'local-markdown',
      displayName: '',
      owns: '/docs',
      enabled: true,
      settings: { folder: 'content' },
      credentials: { token: 'VIEW_TOKEN' },
    });
    const raw = {
      id: 'docs',
      plugin: 'local-markdown',
      displayName: 'Docs',
      owns: ['/a', '=/b'],
      enabled: false,
      settings: { folder: 'raw' },
      credentials: { token: 'RAW_TOKEN' },
    };
    const draft = draftFrom(view, raw);
    assert.equal(draft.owns, '/a\n=/b');
    assert.equal(draft.enabled, false);
    assert.equal(draft.credentials.token, 'RAW_TOKEN');
    assert.deepEqual(draft.settings, { folder: 'raw' });
    assert.notEqual(draft.settings, raw.settings, 'the draft edits a copy');
  });

  test('the saved entry keeps the file’s other keys but never the operator settings', () => {
    const original = {
      id: 'docs',
      plugin: 'local-markdown',
      owns: ['/docs'],
      settings: {},
      operator: { maxDiskBytes: 1 },
      extra: 'kept',
    };
    const draft = {
      ...draftFrom(view, original),
      owns: ' /docs \n/more, /third',
      settings: { folder: 'content', note: '' },
    };
    assert.deepEqual(toRawSource(original, draft, plugin), {
      id: 'docs',
      plugin: 'local-markdown',
      owns: ['/docs', '/more', '/third'],
      settings: { folder: 'content' },
      extra: 'kept',
      credentials: { token: 'VIEW_TOKEN' },
    });
  });

  test('enabled, display name and credentials are written only when they say something', () => {
    const base = draftFrom(view, undefined);
    const written = toRawSource(
      undefined,
      { ...base, displayName: '  Docs  ', credentials: { token: ' T ', empty: ' ' } },
      plugin,
    );
    assert.equal(Object.hasOwn(written, 'enabled'), false, 'enabled by default is not written for a new entry');
    assert.equal(written.displayName, 'Docs');
    assert.deepEqual(written.credentials, { token: 'T' });
    const kept = toRawSource({ ...written, enabled: true }, base, plugin);
    assert.equal(kept.enabled, true, 'an explicit key in the file stays');
    assert.equal(Object.hasOwn(kept, 'displayName'), false, 'an emptied display name is removed');
    assert.equal(toRawSource(undefined, { ...base, enabled: false }, plugin).enabled, false);
    assert.equal(Object.hasOwn(toRawSource(undefined, { ...base, credentials: {} }, plugin), 'credentials'), false);
  });

  test('a new source starts from the first installed plugin, or from none', () => {
    const first = {
      id: 'local-markdown',
      configSchema: { type: 'object', properties: { folder: { type: 'string', default: 'content' } } },
    };
    const draft = newDraft([first, { id: 'other' }]);
    assert.equal(draft.plugin, 'local-markdown');
    assert.equal(draft.enabled, true);
    assert.equal(typeof draft.settings, 'object');
    assert.deepEqual(newDraft([]), {
      id: '',
      plugin: '',
      displayName: '',
      owns: '',
      enabled: true,
      settings: {},
      credentials: {},
    });
  });
});
