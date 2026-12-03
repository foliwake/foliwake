// @foliwake/server/csp (the installed package, from npm) and the engine constants copied into the package.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';
import { foliwakeCspHeader } from '@foliwake/next/config';
import { foliwakeCsp, REACT_SHELL_SCRIPT, REACT_SHELL_SCRIPT_HASH } from '@foliwake/server/csp';
import { CODE_FILE_EXTENSIONS, CODE_ASSET_TYPES, codeFileHeaders } from '@foliwake/release-formats/code-files';
import { CODE_ID_PATTERN as ENGINE_CODE_ID } from '@foliwake/release-formats/branches';
import { compileGlob as engineCompile, globMatches as engineMatches, globProblem as engineProblem } from '@foliwake/release-formats/query';
import { PATH_PATTERN as ENGINE_PATH_PATTERN } from '@foliwake/release-formats/constants';

// The constants and the glob matcher are internal modules of the installed package (not in its `exports`).
const SERVER_DIST = path.join(path.dirname(createRequire(import.meta.url).resolve('@foliwake/server/package.json')), 'dist');
const internal = (file) => import(pathToFileURL(path.join(SERVER_DIST, file)).href);
const { CODE_FILE_TYPES, CODE_ID_PATTERN, PAGE_PATH_PATTERN, SVG_CODE_CSP } = await internal('constants.js');
const { compileGlob, globMatches, globProblem } = await internal('glob.js');

describe('csp', () => {
  test('self-inline (the decided strategy): no Foliwake host, no strict-dynamic', () => {
    const csp = foliwakeCsp({ strategy: 'self-inline', mediaBase: 'https://media.example.net', reportUri: '/csp-report' });
    assert.equal(csp, "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://media.example.net; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; report-uri /csp-report");
    assert.doesNotMatch(csp, /strict-dynamic|unsafe-eval/);
    assert.match(foliwakeCsp({ strategy: 'self-inline', dev: true }), /script-src 'self' 'unsafe-inline' 'unsafe-eval'.*connect-src 'self' ws: wss:/);
  });

  test('nonce (experimental) carries the hash of React\'s constant shell script', () => {
    const csp = foliwakeCsp({ strategy: 'nonce', nonce: 'MWU0OTUzZWYtMDVjMi00YzBk' });
    assert.match(csp, /script-src 'self' 'nonce-MWU0OTUzZWYtMDVjMi00YzBk' 'sha256-/);
    assert.equal(REACT_SHELL_SCRIPT_HASH, `'sha256-${createHash('sha256').update(REACT_SHELL_SCRIPT).digest('base64')}'`);
    assert.throws(() => foliwakeCsp({ strategy: 'nonce' }), /nonce/);
  });

  test('mediaBase: only the https origin of the media host or site CDN, never a path, scheme or wildcard', () => {
    // A site that resizes images on a CDN (`media.resize: "cdn"`) lists that CDN in every live srcset.
    assert.match(foliwakeCsp({ strategy: 'self-inline', mediaBase: 'https://media.example.net' }), /; img-src 'self' data: blob: https:\/\/media\.example\.net; /);
    assert.match(foliwakeCsp({ strategy: 'self-inline', mediaBase: 'https://media.example.net/images?x=1' }), /; img-src 'self' data: blob: https:\/\/media\.example\.net; /);
    assert.match(foliwakeCsp({ strategy: 'self-inline', mediaBase: null }), /; img-src 'self' data: blob:; /);
    for (const bad of ['http://media.example.net', 'javascript:alert(1)', 'data:image/png,x', 'https://*.example.net', 'https://u:p@media.example.net', 'media.example.net', "https://a.b; script-src 'unsafe-eval'"]) {
      assert.throws(() => foliwakeCsp({ strategy: 'self-inline', mediaBase: bad }), /mediaBase/, bad);
    }
  });

  test('foliwakeCspHeader: a site image CDN named as app.media (transform null) is in img-src', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-csp-'));
    try {
      const file = path.join(dir, 'foliwake.remote.json');
      const config = (media) => ({ version: 2, site: 's', live: { url: 'http://127.0.0.1:9' }, app: { pages: ['/**'], ...(media ? { media } : {}) } });
      await writeFile(file, JSON.stringify(config({ base: 'https://media.example.net', transform: null })));
      assert.match(foliwakeCspHeader({ configFile: file, dev: false }), /; img-src 'self' data: blob: https:\/\/media\.example\.net; /);
      await writeFile(file, JSON.stringify(config(null)));
      assert.match(foliwakeCspHeader({ configFile: file, dev: false }), /; img-src 'self' data: blob:; /);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('extra sources are validated', () => {
    assert.match(foliwakeCsp({ strategy: 'self-inline', extra: { 'connect-src': ['https://api.example.org'] } }), /connect-src 'self' https:\/\/api\.example\.org/);
    assert.throws(() => foliwakeCsp({ strategy: 'self-inline', extra: { 'script-src': ["'self'; script-src *"] } }), /invalid source/);
    assert.throws(() => foliwakeCsp({ strategy: 'self-inline', reportUri: 'https://x' }), /reportUri/);
  });
});

describe('copied engine constants equal the engine\'s', () => {
  test('code ids, code file types, SVG sandbox', () => {
    assert.equal(CODE_ID_PATTERN.source, ENGINE_CODE_ID.source);
    assert.deepEqual(Object.keys(CODE_FILE_TYPES).sort(), [...CODE_FILE_EXTENSIONS].sort());
    for (const [ext, type] of Object.entries(CODE_ASSET_TYPES)) assert.equal(CODE_FILE_TYPES[ext], type, ext);
    assert.equal(SVG_CODE_CSP, codeFileHeaders('.svg')['Content-Security-Policy']);
  });

  test('page paths: the engine grammar', () => {
    const accepted = ['/', '/a', '/lessons/a-b', '/lessons/plant_basics/plant_watering-2'];
    const refused = ['', 'a', '/a/', '//a', '/A', '/a__b', '/a_', '/_a', '/a_-b', '/a--b', '/a-', '/a.b'];
    for (const p of accepted) assert.ok(PAGE_PATH_PATTERN.test(p) && ENGINE_PATH_PATTERN.test(p), p);
    for (const p of refused) assert.ok(!PAGE_PATH_PATTERN.test(p) && !ENGINE_PATH_PATTERN.test(p), p);
  });

  test('page globs behave like the query index', () => {
    const globs = ['/', '/**', '/lessons/**', '/lessons/*', '/a*b/c', '/*-x/**/y', '/x/**/**', 'x', '/A', '/a//b', '/a/', '/a_b/*_x', '/a.b'];
    const paths = ['/', '/lessons', '/lessons/a', '/lessons/a/b', '/ab/c', '/axxb/c', '/q-x/y', '/q-x/1/2/y', '/x', '/x/y', '/a_b/c_x'];
    for (const glob of globs) {
      assert.equal(globProblem(glob), engineProblem(glob), glob);
      if (globProblem(glob)) continue;
      for (const p of paths) assert.equal(globMatches(compileGlob(glob), p), engineMatches(engineCompile(glob), p), `${glob} ${p}`);
    }
  });
});
