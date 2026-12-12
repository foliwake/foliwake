// The kinds registry (src/files/kinds.ts): one entry per kind, each extension in one kind with a media type of the
// shared table, lookups that honour the site's `files` setting, and no kind a browser runs or renders as a page.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DATA_FILE_TYPES } from '@foliwake/release-formats/data-files';
import {
  FILE_KINDS,
  allowableKinds,
  dataExtensionsOf,
  dataSettingsOfExtensions,
  fileContentType,
  kindFor,
  kindForAny,
} from '../../dist/files/kinds.js';

const NONE = { allow: [], maxReleaseBytes: 1 };
const NEVER = ['.html', '.htm', '.xhtml', '.svg', '.js', '.mjs', '.wasm', '.exe', '.sh'];

test('the registry: geojson, audio and text, each extension in exactly one kind, each with a media type', () => {
  assert.deepEqual(
    FILE_KINDS.map((kind) => kind.id),
    ['geojson', 'audio', 'text'],
  );
  const all = FILE_KINDS.flatMap((kind) => kind.extensions);
  assert.equal(new Set(all).size, all.length, 'no extension in two kinds');
  for (const extension of all) {
    assert.equal(extension, extension.toLowerCase());
    assert.ok(DATA_FILE_TYPES[extension], `${extension} has a media type`);
  }
  for (const kind of FILE_KINDS) {
    assert.ok(kind.maxBytes > 0 && kind.noun && kind.tooLargeFix, kind.id);
  }
});

test('never a kind: types a browser runs or renders as a page', () => {
  for (const extension of NEVER) {
    assert.equal(kindForAny(extension), null, extension);
    assert.equal(kindFor(extension, { allow: [extension], maxReleaseBytes: 1 }), null, extension);
    assert.equal(DATA_FILE_TYPES[extension], undefined, extension);
  }
  assert.equal(fileContentType('.html'), 'application/octet-stream');
});

test('lookups: nothing without the setting; `allow` kinds only when the site lists their extensions', () => {
  assert.equal(kindFor('.geojson', null), null);
  assert.equal(kindFor('.geojson', NONE)?.id, 'geojson');
  assert.equal(kindFor('.MP3'.toLowerCase(), NONE)?.id, 'audio');
  assert.equal(kindFor('.csv', NONE), null);
  assert.equal(kindFor('.csv', { allow: ['.csv'], maxReleaseBytes: 1 })?.id, 'text');
  assert.equal(kindFor('.json', { allow: ['.csv'], maxReleaseBytes: 1 }), null);
  assert.deepEqual(
    allowableKinds().map((kind) => kind.id),
    ['text'],
  );
});

test('the extensions a plugin is told, and the settings they stand for', () => {
  assert.deepEqual(dataExtensionsOf(NONE), ['.geojson', '.mp3']);
  const withCsv = { allow: ['.csv'], maxReleaseBytes: 1 };
  assert.deepEqual(dataExtensionsOf(withCsv), ['.csv', '.geojson', '.mp3']);
  assert.deepEqual(dataSettingsOfExtensions(['.mp3', '.csv', '.geojson']).allow, ['.csv']);
  assert.deepEqual(dataSettingsOfExtensions(['.html']).allow, []);
});
