// The key grammar of an inspection (src/inspect/keys.ts): what an entry may name in storage, the media extensions
// derived from the engine's own tables, and the two reference types (a target grants nothing; a probe is made only
// from a public-object target, and a look-alike object is refused).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IMAGE_EXTENSIONS } from '@foliwake/release-formats/constants';
import { DATA_FILE_FORMATS } from '@foliwake/release-formats/data-files';
import { DOWNLOAD_ONLY_EXTENSION } from '@foliwake/release-formats/download-only';

import { REFERENCE_IMAGE_EXTENSIONS } from '../../dist/content/reference-images.js';
import {
  PUBLIC_MEDIA_EXTENSIONS,
  isProbeKey,
  isProbeRef,
  isRecordKey,
  originalTarget,
  parsePublicObject,
  probeOf,
  recordTarget,
  usesRecordOf,
  usesTarget,
} from '../../dist/inspect/keys.js';

const H = 'a'.repeat(64);

test('published media of every kind are public objects', () => {
  const copies = ['.webp', '.jpg', '.jpeg', '.png', '.gif', '.avif'].map((ext) => `media/${H}${ext}`);
  const references = [`media/${H}.svg`, `media/${H}.png`];
  const data = ['.csv', '.json', '.geojson', '.txt', '.mp3', '.fwix', '.zip'].map((ext) => `media/${H}${ext}`);
  for (const key of [...copies, ...references, ...data]) {
    assert.equal(parsePublicObject(key, 'live')?.kind, 'media', key);
    assert.equal(parsePublicObject(key, 'preview')?.kind, 'media', key);
  }
  assert.equal(parsePublicObject(`blobs/sha256/${H}`, 'live')?.kind, 'body');
  assert.equal(parsePublicObject(`preview/blobs/sha256/${H}`, 'preview')?.kind, 'body');
  assert.equal(parsePublicObject(`preview/markdown/sha256/${H}`, 'preview')?.kind, 'markdown');
  assert.equal(parsePublicObject(`preview/media/${H}.webp`, 'preview')?.kind, 'media', 'legacy preview media');
});

test('anything else is refused: other namespaces, channels, traversal, names and extensions', () => {
  const refused = [
    [`preview/media/${H}.webp`, 'live'],
    [`preview/blobs/sha256/${H}`, 'live'],
    [`blobs/sha256/${H}`, 'preview'],
    [`preview/markdown/sha256/${H}`, 'live'],
    [`private/${H}.png`, 'live'],
    [`media/../private/${H}.png`, 'live'],
    [`media/${H}.webp/../x`, 'live'],
    [`assets/${H}.webp`, 'live'],
    [`media/${'A'.repeat(64)}.webp`, 'live'],
    [`media/${'g'.repeat(64)}.webp`, 'live'],
    [`media/${H}.exe`, 'live'],
    [`media/${H}`, 'live'],
    [`blobs/sha256/${H}x`, 'live'],
    ['', 'live'],
    [`media/${'a'.repeat(400)}.webp`, 'live'],
    [42, 'live'],
  ];
  for (const [key, channel] of refused) assert.equal(parsePublicObject(key, channel), null, `${key} on ${channel}`);
});

test('the media extensions are the union of the three engine tables and the format of downloads', () => {
  const tables = [...IMAGE_EXTENSIONS, ...REFERENCE_IMAGE_EXTENSIONS, ...Object.keys(DATA_FILE_FORMATS)];
  const union = new Set([...tables, DOWNLOAD_ONLY_EXTENSION]);
  assert.deepEqual([...PUBLIC_MEDIA_EXTENSIONS], [...union].sort());
  assert.ok(PUBLIC_MEDIA_EXTENSIONS.includes('.svg'));
});

test('record grammars: exactly the records an inspection reads', () => {
  const allowed = [
    'site.json',
    'refs/live.json',
    'refs/preview.json',
    `site-releases/sr_${'1'.repeat(32)}.json`,
    `preview/site-releases/sr_${'1'.repeat(32)}.json`,
    `content-releases/cr_${H}.json`,
    `lookups/versions/${H}.json`,
    `lookups/files/sha256/${H}`,
    `lookups/history/sha256/${H}`,
    `preview/content-releases/cr_${H}.json`,
    `bindings/v1/entities/uses/${H}.json`,
    `bindings/v1/assets/uses/${H}.json`,
    `bindings/v1/evidence/sr_${'1'.repeat(32)}.json`,
  ];
  for (const key of allowed) assert.equal(isRecordKey(key), true, key);
  const refused = [
    'refs/other.json',
    `bindings/v1/other/uses/${H}.json`,
    `bindings/v1/entities/usage/sr_${'1'.repeat(32)}.json`,
    `code-releases/cd_${H}.json`,
    'history/named-versions.json',
    `catalog/v1/epoch.json`,
    `private/${H}.png`,
    `media/${H}.webp`,
  ];
  for (const key of refused) assert.equal(isRecordKey(key), false, key);
});

test('a uses record is a record target, of each binding domain and of no other', () => {
  for (const domain of ['entities', 'assets']) {
    const target = usesTarget(domain, `sha256:${H}`);
    assert.deepEqual({ ...target }, { class: 'record', key: `bindings/v1/${domain}/uses/${H}.json`, kind: null });
    assert.deepEqual(usesRecordOf(target), { domain, digest: `sha256:${H}` });
  }
  assert.equal(usesRecordOf(recordTarget('site.json')), null);
  assert.equal(usesTarget('other', `sha256:${H}`), null);
  assert.equal(usesTarget('entities', H), null);
});

test('the original of a bound version: a private image key, or a delivered file by the public grammar', () => {
  const original = originalTarget('private', `${H}.png`, 'live');
  assert.deepEqual({ ...original }, { class: 'private-object', key: `private/${H}.png`, kind: null });
  assert.equal(originalTarget('media', `${H}.csv`, 'live').class, 'public-object');
  assert.equal(originalTarget('private', `${H}.svg`, 'live').class, 'private-object');
  const refused = [`${H}.csv`, `${H}.svgz`, `${H}`, `${'A'.repeat(64)}.png`, `derived/${H}.png`, `../${H}.png`, ''];
  for (const name of refused) assert.equal(originalTarget('private', name, 'live'), null, name);
  for (const key of ['site.json', `private/derived/${H}.png`, `private/${H}.csv`, `catalog/v1/epoch.json`]) {
    assert.equal(isProbeKey(key), false, key);
  }
});

test('probes are made only from issued targets of stored objects', () => {
  const media = parsePublicObject(`media/${H}.webp`, 'live');
  assert.equal(isProbeRef(probeOf(media)), true);
  assert.equal(isProbeRef(probeOf(originalTarget('private', `${H}.png`, 'live'))), true);
  assert.throws(() => probeOf(recordTarget('site.json')), TypeError);
  assert.throws(() => probeOf(usesTarget('entities', `sha256:${H}`)), TypeError);
  assert.throws(() => probeOf({ class: 'public-object', key: media.key, kind: 'media' }), TypeError, 'a look-alike');
  assert.equal(isProbeRef({ key: media.key }), false);
});
