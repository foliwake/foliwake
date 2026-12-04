// The settings form's pure helpers (admin-ui/src/forms/schema.ts, forms/OptionalFields.tsx' rules): a field's
// default, what counts as a value entered, and an optional group nobody filled in left out of the saved entry.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { defaultValue, hasValue, pruneEmpty, validateValue } = await importSource('forms/schema.ts');

const git = {
  type: 'object',
  properties: {
    repository: { type: 'string', title: 'Repository URL' },
    branch: { type: 'string', title: 'Branch', default: 'main' },
    subfolder: { type: 'string', title: 'Subfolder' },
    driveImages: {
      type: 'object',
      title: 'Images from a Google Drive folder',
      properties: {
        auth: { type: 'string', title: 'Google authentication' },
        folderId: { type: 'string', title: 'Drive folder ID' },
      },
      required: ['auth', 'folderId'],
    },
  },
  required: ['repository', 'branch'],
};

describe('settings form', () => {
  test('a new source starts with the schema defaults (Branch: main); optional groups start absent', () => {
    assert.deepEqual(defaultValue(git), { repository: '', branch: 'main' });
  });

  test('a value entered: text, a list item or a group with one', () => {
    assert.equal(hasValue(''), false);
    assert.equal(hasValue({ auth: '', folderId: undefined }), false);
    assert.equal(hasValue([]), false);
    assert.equal(hasValue({ folderId: 'abc' }), true);
    assert.equal(hasValue(false), true);
  });

  test('an optional group nobody filled in is not saved, so its required fields are not asked for', () => {
    const settings = pruneEmpty(git, {
      repository: 'https://example.com/r',
      branch: 'main',
      subfolder: '',
      driveImages: { folderId: '' },
    });
    assert.deepEqual(settings, { repository: 'https://example.com/r', branch: 'main' });
    assert.deepEqual(validateValue(git, settings), {});
  });

  test('a group that is used needs its required fields', () => {
    const settings = pruneEmpty(git, {
      repository: 'https://example.com/r',
      branch: 'main',
      driveImages: { folderId: 'abc' },
    });
    assert.deepEqual(validateValue(git, settings, 'settings'), {
      'settings.driveImages.auth': 'Google authentication is required.',
    });
  });
});
