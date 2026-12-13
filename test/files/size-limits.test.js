// Size limits in three layers (src/files/size-limits.ts, src/sites/file-limits.ts): the registry's default, the
// installation's ceiling (its top-level `files`), the site's `files.limits.<kind>.maxBytes`. The effective limit is
// the site's (or the default) held to the ceiling; a site above the ceiling is refused, naming it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fileKindById } from '../../dist/files/kinds.js';
import { DEFAULT_FILE_CEILINGS, kindLimitOf, tooLargeProblem } from '../../dist/files/size-limits.js';
import { fileCeilingsOf, installationFileProblems } from '../../dist/sites/file-limits.js';
import { fileSettingProblems, resolveDataSettings } from '../../dist/sites/file-settings.js';
import { buildPage, errors, pageText } from '../content/data-helpers.js';

const MB = 1024 * 1024;
const audio = (maxBytes) => ({ files: { limits: { audio: { maxBytes } } } });

test('a site without new keys: the registry defaults, the release total as before', () => {
  const settings = resolveDataSettings({ files: {} });
  assert.equal(settings.maxReleaseBytes, 50 * MB);
  assert.deepEqual(settings.limits.audio, { maxBytes: 20 * MB, siteMaxBytes: null, ceilingBytes: 200 * MB });
  assert.deepEqual(settings.limits.geojson, { maxBytes: 5 * MB, siteMaxBytes: null, ceilingBytes: 50 * MB });
  assert.equal(resolveDataSettings({}), null);
  assert.deepEqual(fileSettingProblems({ files: {} }), []);
});

test('a site raises a kind up to the installation ceiling; above it is refused, naming the ceiling', () => {
  assert.deepEqual(fileSettingProblems(audio(150 * MB)), []);
  assert.equal(resolveDataSettings(audio(150 * MB)).limits.audio.maxBytes, 150 * MB);
  const [problem] = fileSettingProblems(audio(300 * MB));
  assert.match(problem, /"files\.limits\.audio\.maxBytes" must be a whole number of bytes from 1 to 209715200/);
  assert.match(problem, /200 MB, this installation's ceiling/);
  for (const bad of [0, -1, 1.5, '20', null]) assert.equal(fileSettingProblems(audio(bad)).length, 1, String(bad));
});

test('the shape of `files.limits`: data kinds only, `maxBytes` only; the `data` alias has no limits', () => {
  const unknownKind = fileSettingProblems({ files: { limits: { video: { maxBytes: 1 } } } });
  assert.match(unknownKind[0], /cannot name the kind "video" \(kinds: geojson, audio, text\)/);
  const image = fileSettingProblems({ files: { limits: { image: { maxBytes: 1 } } } });
  assert.match(image[0], /the size of images is not a setting yet/);
  const extra = fileSettingProblems({ files: { limits: { audio: { maxBytes: MB, days: 1 } } } });
  assert.match(extra[0], /unknown key "files\.limits\.audio\.days"/);
  assert.match(fileSettingProblems({ files: { limits: { audio: 5 } } })[0], /must be an object/);
  assert.match(fileSettingProblems({ data: { limits: {} } })[0], /unknown key "data\.limits"/);
});

test('the installation sets its ceilings: higher or lower, and never a whole check over 64 MiB', () => {
  assert.deepEqual(installationFileProblems(undefined), []);
  const raised = { limits: { audio: { maxBytes: 20 * 1024 * MB } }, maxReleaseBytes: 4 * 1024 * MB };
  assert.deepEqual(installationFileProblems(raised), []);
  const ceilings = fileCeilingsOf(raised);
  assert.deepEqual(fileSettingProblems(audio(1024 * MB), ceilings), []);
  assert.deepEqual(fileSettingProblems({ files: { maxReleaseBytes: 2 * 1024 * MB } }, ceilings), []);
  assert.equal(fileSettingProblems({ files: { maxReleaseBytes: 2 * 1024 * MB } }).length, 1, 'default: 1 GB');
  const whole = installationFileProblems({ limits: { geojson: { maxBytes: 65 * MB } } });
  assert.match(whole[0], /what a check of the whole file reads/);
  assert.match(installationFileProblems({ ceilings: {} })[0], /unknown key "files\.ceilings"/);
  assert.equal(fileCeilingsOf({ limits: { geojson: { maxBytes: 65 * MB } } }), DEFAULT_FILE_CEILINGS);
});

test('the effective limit is the site limit held to the ceiling; a lower ceiling lowers the default too', () => {
  const lowered = fileCeilingsOf({ limits: { audio: { maxBytes: 10 * MB } }, maxReleaseBytes: 30 * MB });
  const settings = resolveDataSettings({ files: {} }, lowered);
  assert.deepEqual(settings.limits.audio, { maxBytes: 10 * MB, siteMaxBytes: null, ceilingBytes: 10 * MB });
  assert.equal(settings.maxReleaseBytes, 30 * MB);
  const kind = fileKindById('audio');
  assert.deepEqual(kindLimitOf(kind, 5 * MB, lowered), {
    maxBytes: 5 * MB,
    siteMaxBytes: 5 * MB,
    ceilingBytes: 10 * MB,
  });
});

test('the refusal names the site limit and the ceiling, and how to raise the limit while it can', () => {
  const kind = fileKindById('audio');
  const below = tooLargeProblem(kind, kindLimitOf(kind, undefined, DEFAULT_FILE_CEILINGS), '"a.mp3"', 31 * MB);
  assert.equal(below.code, 'CONTENT_DATA_TOO_LARGE');
  const limits = `this site's audio limit is 20 MB; the installation allows up to 200 MB`;
  const expected = `"a.mp3" is 31 MB, over the limit: ${limits}.`;
  assert.equal(below.message, expected);
  assert.match(below.fix, /`foliwake site set files\.limits\.audio\.maxBytes <bytes>`/);
  const atCeiling = tooLargeProblem(kind, kindLimitOf(kind, 200 * MB, DEFAULT_FILE_CEILINGS), '"a.mp3"', 201 * MB);
  assert.doesNotMatch(atCeiling.fix, /site set/);
  assert.match(atCeiling.fix, /This installation allows at most 200 MB per file\./);
});

test('acceptance: an MP3 over 20 MB is refused by default and accepted once files.limits.audio allows it', async () => {
  const big = new Uint8Array(25 * MB);
  big.set([0x49, 0x44, 0x33]);
  const files = { 'p.md': pageText('[Listen](./audio/long.mp3)'), 'audio/long.mp3': big };
  const refused = await buildPage(files, { data: resolveDataSettings({ files: {} }) });
  assert.equal(errors(refused)[0].code, 'CONTENT_DATA_TOO_LARGE');
  const accepted = await buildPage(files, { data: resolveDataSettings(audio(30 * MB)) });
  assert.deepEqual(errors(accepted), []);
});
