// Size limits in three layers (src/files/size-limits.ts, src/sites/file-limits.ts): the registry's default, the
// installation's ceiling (its top-level `files`), the site's `files.limits.<kind>.maxBytes`. The effective limit is
// the site's (or the default) held to the ceiling; a site above the ceiling is refused, naming it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fileKindById } from '../../dist/files/kinds.js';
import { bytesReader } from '../../dist/files/byte-reader.js';
import { DEFAULT_FILE_CEILINGS, imageLimitsOf, kindLimitOf, tooLargeProblem } from '../../dist/files/size-limits.js';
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

test('the shape of `files.limits`: registry kinds only, `maxBytes` only; the `data` alias has no limits', () => {
  const unknownKind = fileSettingProblems({ files: { limits: { hologram: { maxBytes: 1 } } } });
  assert.match(
    unknownKind[0],
    /cannot name the kind "hologram" \(kinds: geojson, audio, text, indexed, video, image\)/,
  );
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

test('the refusal names the site limit and the ceiling, exactly, and how to raise the limit while it can', () => {
  const kind = fileKindById('audio');
  const below = tooLargeProblem(kind, {}, '"a.mp3"', 31 * MB);
  assert.equal(below.code, 'CONTENT_DATA_TOO_LARGE');
  const ceiling = 'the installation allows up to 200 MB (209715200 bytes)';
  const limits = `this site's audio limit is 20 MB (20971520 bytes); ${ceiling}`;
  assert.equal(below.message, `"a.mp3" is 31 MB (32505856 bytes), over the limit: ${limits}.`);
  const command = '`foliwake site set files.limits.audio.maxBytes <bytes>`, or in the project file';
  const raise = `raise "files.limits.audio.maxBytes" up to 200 MB (209715200 bytes): ${command}`;
  assert.equal(below.fix, `${kind.tooLargeFix} Or ${raise}.`);
  const tiny = tooLargeProblem(
    kind,
    { limits: { audio: kindLimitOf(kind, 1024, DEFAULT_FILE_CEILINGS) } },
    '"a"',
    1025,
  );
  assert.match(tiny.message, /\(1025 bytes\), over the limit: this site's audio limit is 0\.0 MB \(1024 bytes\)/);
  const small = fileCeilingsOf({ limits: { audio: { maxBytes: 1024 } } });
  const atSmall = tooLargeProblem(kind, resolveDataSettings({ files: {} }, small), '"a"', 2048);
  assert.match(atSmall.message, /the installation allows up to 0\.0 MB \(1024 bytes\)\.$/);
  const atCeiling = tooLargeProblem(kind, resolveDataSettings(audio(200 * MB)), '"a.mp3"', 201 * MB);
  assert.equal(
    atCeiling.fix,
    `${kind.tooLargeFix} This installation allows at most 200 MB (209715200 bytes) per file.`,
  );
  const legacy = tooLargeProblem(kind, resolveDataSettings({ data: {} }), '"a.mp3"', 31 * MB);
  assert.match(legacy.fix, /Or rename the site's "data" setting to "files" .*, then raise "files\.limits\.audio/);
});

test('images: a site lowers its image limit; the pipeline gets it only when it differs from the default', () => {
  assert.deepEqual(fileSettingProblems({ files: { limits: { image: { maxBytes: 5 * MB } } } }), []);
  assert.match(fileSettingProblems({ files: { limits: { image: { maxBytes: 30 * MB } } } })[0], /from 1 to 20971520/);
  assert.deepEqual(imageLimitsOf(resolveDataSettings({ files: { limits: { image: { maxBytes: 5 * MB } } } })), {
    maxBytes: 5 * MB,
  });
  assert.deepEqual(imageLimitsOf(resolveDataSettings({ files: {} })), {});
  assert.deepEqual(imageLimitsOf(null), {});
  const lowered = installationFileProblems({ limits: { image: { maxBytes: MB } } });
  assert.match(lowered[0], /image\.maxBytes" of the installation cannot be below 20971520/, 'sites without files');
  const raised = fileCeilingsOf({ limits: { image: { maxBytes: 40 * MB } } });
  assert.deepEqual(fileSettingProblems({ files: { limits: { image: { maxBytes: 30 * MB } } } }, raised), []);
});

test('a ByteReader reads only whole, in-bounds spans of what was loaded', () => {
  const reader = bytesReader(new Uint8Array([1, 2, 3]), 10);
  assert.deepEqual([...reader.read(0, 3)], [1, 2, 3]);
  for (const [offset, length] of [
    [0, -1],
    [-1, 1],
    [0.5, 1],
    [0, 1.5],
    [0, Number.MAX_SAFE_INTEGER + 1],
  ]) {
    assert.throws(() => reader.read(offset, length), RangeError, `${offset}, ${length}`);
  }
  assert.throws(() => reader.read(2, 2), RangeError, 'past what was loaded');
  assert.deepEqual([...bytesReader(new Uint8Array([1, 2]), 2).read(1, 5)], [2], 'cut at the end of the file');
  assert.throws(() => bytesReader(new Uint8Array(3), 2), RangeError, 'more loaded than the file holds');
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
