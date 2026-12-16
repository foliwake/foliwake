// The two path rules: the dashboard's, and the stricter one for core's answers.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withoutAbsolutePaths, withoutPaths, withoutServerPaths } from '../../dist/shared/without-paths.js';

test('free text: absolute paths go, wherever they stand', () => {
  for (const text of [
    'local:/srv/old-checkout',
    'failed:/srv/private/key',
    'path /custom-root/private/file',
    'owns /a/b, /c/d',
    'file:///srv/x',
    'C:\\Users\\me\\x',
    'see (/srv/x)',
    '~/secrets/k',
    '\\\\server\\share\\x',
    'key=/srv/x',
  ]) {
    assert.doesNotMatch(withoutAbsolutePaths(text), /srv|custom-root|private|\/a\/b|\/c\/d|Users|secrets|server/, text);
  }
});

test('free text: a page path is redacted too, it cannot be told from a filesystem path', () => {
  assert.equal(withoutAbsolutePaths('page /docs/a failed'), 'page <path> failed');
});

test('free text: URLs stay whole', () => {
  for (const url of [
    'https://example.com/a/b',
    'https://[::1]/docs/a',
    'https://example.com/x?next=/docs/a',
    'http://127.0.0.1:8090/x',
  ]) {
    assert.equal(withoutAbsolutePaths(`see ${url} now`), `see ${url} now`);
  }
  assert.equal(withoutAbsolutePaths('see https://user:token@example.com/a'), 'see https://***@example.com/a');
});

test('free text: a known directory is not rewritten inside a URL', () => {
  assert.equal(
    withoutAbsolutePaths('https://example.com/opt/state/x and /opt/state/db', ['/opt/state']),
    'https://example.com/opt/state/x and <path>',
  );
});

test('free text: relative paths and the punctuation after a path stay', () => {
  assert.equal(
    withoutAbsolutePaths('src/app.md:3 cannot /write, or /read. Try ./x'),
    'src/app.md:3 cannot <path>, or <path>. Try ./x',
  );
});

test('free text: a known directory with spaces goes; any other path with spaces is best effort', () => {
  assert.equal(withoutAbsolutePaths('failed at /opt/state dir/db', ['/opt/state dir']), 'failed at <path>');
  assert.equal(withoutAbsolutePaths('failed at /srv/a b/c'), 'failed at <path> b/c');
});

test('the dashboard keeps its own rule', () => {
  assert.equal(withoutPaths('path /docs/a'), 'path /docs/a');
  assert.equal(withoutPaths('local:/srv/old-checkout'), 'local:/srv/old-checkout');
});

test('the quoted paths of a file system error go whole, with the blanks and brackets in them', () => {
  const copy = "ENOSPC: no space left on device, copyfile '/mnt/Client Acme (old)/a b.md' -> '/work/It's Acme/a b.md'";
  const hidden = "ENOSPC: no space left on device, copyfile '<path>' -> '<path>'";
  for (const rule of [withoutPaths, withoutAbsolutePaths, (text) => withoutServerPaths(text, [])]) {
    assert.equal(rule(`Failed (${copy}). Try again, it's safe.`), `Failed (${hidden}). Try again, it's safe.`);
    assert.equal(rule("ENOENT: no such file, open 'a b/c.md'"), "ENOENT: no such file, open 'a b/c.md'", 'relative');
  }
  const inSite = "ENOENT: no such file or directory, open '/opt/site/content/x.md'";
  const told = "ENOENT: no such file or directory, open '<site>/content/x.md'";
  assert.equal(withoutPaths(inSite, { codeRoot: '/opt/site' }), told, 'the dashboard says where in the site it is');
});

test('texts for an editor: pages stay, the folders of the server go', () => {
  const hide = (text) => withoutServerPaths(text, ['/work/Acme state', undefined]);
  assert.equal(
    hide('Page /articles/a: look at https://example.com/home/a'),
    'Page /articles/a: look at https://example.com/home/a',
  );
  assert.equal(hide('in /work/Acme state/tmp/x, again'), 'in <path> again');
  assert.equal(hide('in /srv/x and C:\\Users\\x and file:///x/y'), 'in <path> and <path> and <path>');
});
