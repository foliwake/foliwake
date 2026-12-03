// templates/ in a code release: capture from a commit, the validated registry, and reading it back.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { readSiteCode } from '../../dist/content/site-code.js';
import { buildCodeRelease, readCodeTemplates, verifyCodeArtifact } from '../../dist/publish/code.js';
import { captureRevision } from '../../dist/publish/git.js';
import { codeReleaseId } from '../../dist/publish/records.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, git, gitInit } from '../publish/helpers.js';
import { HTML_CONTRACT } from '../../dist/publish/records.js';

const SCENE_BLOCK = JSON.stringify({ fields: [{ name: 'text', type: 'text' }] });
const LESSON = { label: 'Lesson', paths: ['/lessons/**'], blocks: ['scene'] };

function baseInputs() {
  return new Map([
    ['scripts/components.js', Buffer.from('// loader\n')],
    ['styles/styles.css', Buffer.from('/* site */\n')],
    ['components/scene/scene.json', Buffer.from(SCENE_BLOCK)],
  ]);
}

function inputsWith(files) {
  const inputs = baseInputs();
  for (const [file, text] of Object.entries(files)) inputs.set(file, Buffer.from(text));
  return inputs;
}

function lessonFiles(definition = LESSON) {
  return { 'templates/lesson/lesson.json': JSON.stringify(definition) };
}

async function problemsOf(files) {
  const build = await buildCodeRelease({ inputs: inputsWith(files), htmlContract: HTML_CONTRACT });
  return (build.problems ?? []).join('\n');
}

async function storeRelease(store, build) {
  const id = codeReleaseId(build.record);
  await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(build.record), 'application/json');
  for (const [file, bytes] of build.files) await store.putCreateOnly(`code/${id}/${file}`, bytes, 'application/octet-stream');
  return id;
}

describe('template registry of a code release', () => {
  test('without templates/ the release has no registry file', async () => {
    const build = await buildCodeRelease({ inputs: baseInputs(), htmlContract: HTML_CONTRACT });
    assert.equal(build.problems, undefined);
    assert.equal(build.files.has('templates.json'), false);
    assert.equal(Object.hasOwn(build.record.files, 'templates.json'), false);
  });

  test('the registry holds each definition and which assets exist, digest-listed', async () => {
    const build = await buildCodeRelease({
      htmlContract: HTML_CONTRACT,
      inputs: inputsWith({
        ...lessonFiles(),
        'templates/lesson/lesson.css': '/* lesson */\n',
        'templates/landing/landing.json': JSON.stringify({ label: 'Landing', paths: ['/'] }),
        'templates/landing/landing.js': '// landing\n',
      }),
    });
    assert.equal(build.problems, undefined);
    const bytes = build.files.get('templates.json');
    assert.deepEqual(JSON.parse(bytes.toString('utf8')), {
      schema: 'foliwake-templates/1',
      templates: {
        lesson: { ...LESSON, css: true, js: false },
        landing: { label: 'Landing', paths: ['/'], css: false, js: true },
      },
    });
    assert.equal(build.record.files['templates.json'], digestBytes(bytes));
    assert.ok(Object.hasOwn(build.record.files, 'templates/lesson/lesson.css'));
  });

  test('other files of a template folder are released and scanned like any code file', async () => {
    const build = await buildCodeRelease({
      htmlContract: HTML_CONTRACT,
      inputs: inputsWith({
        ...lessonFiles(),
        'templates/lesson/lesson.js': "import './progress.js';\nimport '../../scripts/components.js';\n",
        'templates/lesson/progress.js': '// progress\n',
      }),
    });
    assert.equal(build.problems, undefined);
    assert.match(
      await problemsOf({ ...lessonFiles(), 'templates/lesson/lesson.js': "import './gone.js';\n" }),
      /templates\/lesson\/lesson\.js: reference "\.\/gone\.js" resolves to templates\/lesson\/gone\.js/,
    );
  });

  test('an invalid definition refuses the release, naming its file', async () => {
    const file = 'templates/lesson/lesson.json';
    const cases = [
      [{ [file]: '{ not json' }, /TEMPLATE_DEFINITION_INVALID templates\/lesson\/lesson\.json.*Not valid JSON/],
      [{ [file]: JSON.stringify({ ...LESSON, extra: 1 }) }, /Unknown key "extra"/],
      [{ [file]: JSON.stringify({ paths: ['/x'] }) }, /"label"/],
      [{ [file]: JSON.stringify({ label: 'L', paths: ['nope'] }) }, /must start with/],
      [{ [file]: JSON.stringify({ label: 'L', paths: ['/x'], blocks: 'scene' }) }, /"blocks"/],
      [{ [file]: JSON.stringify({ label: 'L', paths: ['/x'], blocks: ['scene', 'ghost'] }) }, /block "ghost".*not in the site blocks/],
    ];
    for (const [files, pattern] of cases) assert.match(await problemsOf(files), pattern);
  });

  test('blocks naming anything with no captured pack is refused; an empty list is fine', async () => {
    const inputs = new Map([
      ['scripts/components.js', Buffer.from('// loader\n')],
      ['styles/styles.css', Buffer.from('/* site */\n')],
      ['components/plain/plain.css', Buffer.from('/* plain */\n')],
      ['templates/lesson/lesson.json', Buffer.from(JSON.stringify({ label: 'L', paths: ['/x'], blocks: ['scene'] }))],
    ]);
    const refused = await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
    assert.match(refused.problems.join('\n'), /block "scene"/);
    inputs.set('templates/lesson/lesson.json', Buffer.from(JSON.stringify({ label: 'L', paths: ['/x'], blocks: [] })));
    assert.equal((await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT })).problems, undefined);
  });

  test('directory, files and name must agree', async () => {
    assert.match(await problemsOf({ 'templates/Lesson/Lesson.json': JSON.stringify(LESSON) }), /templates\/Lesson.*Invalid template name/);
    assert.match(await problemsOf({ 'templates/lesson/lesson.css': '/* */' }), /templates\/lesson\/lesson\.json.*no definition/);
    assert.match(await problemsOf({ 'templates/lesson/other.json': JSON.stringify(LESSON) }), /templates\/lesson\/lesson\.json.*no definition/);
    assert.match(await problemsOf({ 'templates/stray.css': '/* */' }), /templates\/stray\.css.*not inside a template folder/);
  });

  test('templates.json is generated, never an input', async () => {
    assert.match(await problemsOf({ 'templates.json': '{}' }), /templates\.json is generated/);
  });

  test('verifyCodeArtifact and readCodeTemplates read the registry and check its digest', async () => {
    const store = createMemoryStore();
    const build = await buildCodeRelease({ inputs: inputsWith({ ...lessonFiles(), 'templates/lesson/lesson.css': '/* */' }), htmlContract: HTML_CONTRACT });
    const id = await storeRelease(store, build);
    const artifact = await verifyCodeArtifact(store, id);
    assert.deepEqual(artifact.templates.templates.lesson, { ...LESSON, css: true, js: false });
    assert.deepEqual(await readCodeTemplates(store, id), artifact.templates);

    const plain = await storeRelease(store, await buildCodeRelease({ inputs: baseInputs(), htmlContract: HTML_CONTRACT }));
    assert.equal((await verifyCodeArtifact(store, plain)).templates, null);
    assert.equal(await readCodeTemplates(store, plain), null);
  });

  test('a damaged registry is CODE_RELEASE_INVALID, never "no templates"', async () => {
    const build = await buildCodeRelease({ inputs: inputsWith(lessonFiles()), htmlContract: HTML_CONTRACT });
    const replace = async (bytes) => {
      const store = createMemoryStore();
      const damaged = { ...build, record: { ...build.record, files: { ...build.record.files, 'templates.json': digestBytes(bytes) } }, files: new Map(build.files).set('templates.json', bytes) };
      return { store, id: await storeRelease(store, damaged) };
    };
    const undecodable = await replace(Buffer.from('{}'));
    await assert.rejects(verifyCodeArtifact(undecodable.store, undecodable.id), { code: 'CODE_RELEASE_INVALID' });
    await assert.rejects(readCodeTemplates(undecodable.store, undecodable.id), { code: 'CODE_RELEASE_INVALID' });
    const wrongFlag = await replace(canonicalBytes({ schema: 'foliwake-templates/1', templates: { lesson: { ...LESSON, css: true, js: false } } }));
    await assert.rejects(verifyCodeArtifact(wrongFlag.store, wrongFlag.id), /templates\/lesson\/lesson\.css/);
    const ghostBlock = await replace(canonicalBytes({ schema: 'foliwake-templates/1', templates: { lesson: { ...LESSON, blocks: ['ghost'], css: false, js: false } } }));
    await assert.rejects(verifyCodeArtifact(ghostBlock.store, ghostBlock.id), /ghost/);

    const store = createMemoryStore();
    const id = codeReleaseId(build.record);
    await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(build.record), 'application/json');
    for (const [file, bytes] of build.files) {
      if (file !== 'templates.json') await store.putCreateOnly(`code/${id}/${file}`, bytes, 'application/octet-stream');
    }
    await store.putCreateOnly(`code/${id}/templates.json`, Buffer.from('{"other":1}'), 'application/json');
    await assert.rejects(readCodeTemplates(store, id), { code: 'CODE_RELEASE_INVALID' });
  });
});

describe('capture of templates/', () => {
  after(cleanupAll);

  async function repository() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-templates-'));
    gitInit(dir);
    await mkdir(path.join(dir, 'templates/lesson'), { recursive: true });
    await writeFile(path.join(dir, 'templates/lesson/lesson.json'), JSON.stringify(LESSON));
    await writeFile(path.join(dir, 'templates/lesson/lesson.css'), '/* */');
    await writeFile(path.join(dir, 'templates/lesson/notes.md'), 'not a code file');
    await writeFile(path.join(dir, 'templates/lesson/.hidden.js'), '// hidden');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'templates');
    return dir;
  }

  test('committed template files of the code types are captured, others are not', async () => {
    const { files } = await captureRevision({ cwd: await repository() });
    assert.deepEqual([...files.keys()].sort(), ['templates/lesson/lesson.css', 'templates/lesson/lesson.json']);
  });

  test('an uncommitted template file refuses capture', async () => {
    const dir = await repository();
    await writeFile(path.join(dir, 'templates/lesson/lesson.js'), '// new');
    await assert.rejects(captureRevision({ cwd: dir }), { code: 'CODE_INPUTS_DIRTY' });
  });

  test('`check` reads the working directory by the same rules', async () => {
    const dir = await repository();
    const refused = await readSiteCode(dir);
    assert.equal(refused.templates, null);
    assert.ok(refused.issues.some((issue) => issue.code === 'TEMPLATE_DEFINITION_INVALID' && /block "scene"/.test(issue.message)));

    await mkdir(path.join(dir, 'components/scene'), { recursive: true });
    await writeFile(path.join(dir, 'components/scene/scene.json'), SCENE_BLOCK);
    const site = await readSiteCode(dir);
    assert.deepEqual(site.issues, []);
    assert.deepEqual(site.templates.templates.lesson, { ...LESSON, css: true, js: false });
  });
});
