// Regression: code release validation (contract §3.2: "every JS
// import specifier and CSS url() is relative and resolves inside the release
// directory") scans JS with regular expressions that only recognise quoted
// specifiers. A dynamic import written with a template literal — or any
// reference built with `new URL(…, import.meta.url)` — is not checked, so a
// release can load code from another release (`/code/<other-id>/…`, mixing
// versions on one page, contract §6.11) or from another origin, and still be
// prepared and promoted.
//
// Expected: CODE_RELEASE_INVALID (or at least a warning) for these references.
// Observed: the release builds without problems or warnings.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { buildCodeRelease } from '../../dist/publish/code.js';
import { REPO } from './helpers.js';
import { HTML_CONTRACT } from '../../dist/publish/records.js';

async function repoInputs() {
  const inputs = new Map();
  async function walk(relative) {
    for (const entry of await readdir(path.join(REPO, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else if (/\.(js|css|json)$/.test(entry.name)) inputs.set(child, await readFile(path.join(REPO, child)));
    }
  }
  for (const root of ['components', 'scripts', 'styles']) await walk(root);
  return inputs;
}

const CASES = {
  'template-literal dynamic import of another release': 'export default async function decorate() { await import(`/code/cd_${"0".repeat(64)}/components/accordion/accordion.js`); }\n',
  'template-literal dynamic import of another origin': 'export default async function decorate() { await import(`https://cdn.example.invalid/x.js`); }\n',
  'new URL escaping the release': 'export default function decorate() { return new URL("../../../cd_other/x.js", import.meta.url); }\n',
};

for (const [name, source] of Object.entries(CASES)) {
  test(`code validation misses a ${name}`, async () => {
    const inputs = await repoInputs();
    inputs.set('components/accordion/extra.js', Buffer.from(source));
    const accordion = inputs.get('components/accordion/accordion.js').toString('utf8');
    inputs.set('components/accordion/accordion.js', Buffer.from(`import './extra.js';\n${accordion}`));
    const built = await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
    assert.ok(built.problems?.length || built.warnings?.length, `release with a ${name} was accepted without any diagnostic`);
    assert.ok(built.problems.some((p) => p.startsWith('components/accordion/extra.js: ')), built.problems.join('\n'));
  });
}

test('the repository code and in-release template/new URL references stay valid', async () => {
  const inputs = await repoInputs();
  inputs.set('components/accordion/extra.js', Buffer.from([
    'const name = "accordion";',
    'export const a = () => import(`./accordion.js`);',
    'export const b = () => import(`./${name}.js`);',
    'export const c = new URL("../../", import.meta.url);',
    'export const d = new URL("accordion.css", import.meta.url);',
    'export const e = new URL(`./${name}.css`, import.meta.url);',
    '',
  ].join('\n')));
  const accordion = inputs.get('components/accordion/accordion.js').toString('utf8');
  inputs.set('components/accordion/accordion.js', Buffer.from(`import './extra.js';\n${accordion}`));
  const built = await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
  assert.deepEqual(built.problems ?? [], []);
  assert.ok(built.record, 'release built');
  const plain = await buildCodeRelease({ inputs: await repoInputs(), htmlContract: HTML_CONTRACT });
  assert.deepEqual(plain.problems ?? [], [], 'the default loader (computed import, new URL("../")) passes');
});

test('a missing or escaping in-release template literal is refused', async () => {
  for (const [source, pattern] of [
    ['export const a = () => import(`./missing.js`);', /missing\.js.*not in the release/],
    ['export const a = () => import(`../../../${x}.js`);', /escapes the release directory/],
    ['export const a = () => import(`lib/${x}.js`);', /is not relative/],
    ['export const b = new URL("../../../../x.js", import.meta.url);', /escapes the release directory/],
    ['export const c = new URL(`//cdn.example.invalid/${x}`, import.meta.url);', /not relative/],
  ]) {
    const inputs = await repoInputs();
    inputs.set('components/accordion/extra.js', Buffer.from(`${source}\n`));
    const accordion = inputs.get('components/accordion/accordion.js').toString('utf8');
    inputs.set('components/accordion/accordion.js', Buffer.from(`import './extra.js';\n${accordion}`));
    const built = await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
    assert.match((built.problems ?? []).join('\n'), pattern, source);
  }
});
