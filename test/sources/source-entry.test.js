// The entry `foliwake source add` builds from its flags (@foliwake/cli's source-entry.ts): Drive folder
// links reduced to their ID, file links and SSH addresses refused with the fix, the defaults
// (identity file-id, key GOOGLE_SA_KEY since @foliwake/cli 0.14.1, branch main).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cliModule } from '../helpers/cli-package.js';

const { driveFolderId, entryOf } = await cliModule('source-entry.js');

const ID = '1AbCdEfGhIjKlMnOp_q-r';

test('Drive folder links: /drive/folders, /drive/u/N/folders, ?id=, a bare ID; a file link is refused', () => {
  for (const link of [
    `https://drive.google.com/drive/folders/${ID}`,
    `https://drive.google.com/drive/folders/${ID}?usp=sharing`,
    `https://drive.google.com/drive/u/1/folders/${ID}`,
    `https://drive.google.com/open?id=${ID}`,
    ` ${ID} `,
  ]) {
    assert.deepEqual(driveFolderId(link), { ok: true, value: ID }, link);
  }
  assert.match(driveFolderId(`https://drive.google.com/file/d/${ID}/view`).problem, /file link; paste the folder/);
  assert.match(driveFolderId(`https://docs.google.com/document/d/${ID}/edit`).problem, /file link/);
  assert.equal(driveFolderId('not a link').ok, false);
  assert.equal(driveFolderId('https://drive.google.com/drive/my-drive').ok, false);
});

test('a Drive entry: identity file-id and the installation key by default', () => {
  const built = entryOf(
    { plugin: 'google-drive-markdown', id: 'lessons', owns: ['/lessons'], folder: ID, subfolder: 'Georgia' },
    undefined,
  );
  assert.deepEqual(built.value, {
    id: 'lessons',
    plugin: 'google-drive-markdown',
    owns: ['/lessons'],
    settings: { auth: 'service-account', folderId: ID, identity: 'file-id', subfolder: 'Georgia' },
    credentials: { serviceAccountKey: 'GOOGLE_SA_KEY' },
  });
  const front = entryOf(
    { plugin: 'google-drive-markdown', id: 'x', owns: ['/x'], folder: ID, identity: 'front-matter', key: 'OTHER_KEY' },
    [{ match: 'a.md', path: '/x' }],
  );
  assert.equal(front.value.settings.identity, 'front-matter');
  assert.deepEqual(front.value.credentials, { serviceAccountKey: 'OTHER_KEY' });
  assert.deepEqual(front.value.mappings, [{ match: 'a.md', path: '/x' }]);
  assert.match(
    entryOf({ plugin: 'google-drive-markdown', id: 'x', owns: ['/x'] }, undefined).problem,
    /--folder is required/,
  );
});

test('Git: https only (an SSH address gets the fix), branch main by default, token as a name; Drupal languages', () => {
  const git = entryOf(
    {
      plugin: 'git-markdown',
      id: 'docs',
      owns: ['/docs'],
      repository: 'https://github.com/acme/docs',
      token: 'DOCS_TOKEN',
    },
    undefined,
  );
  assert.deepEqual(git.value.settings, { repository: 'https://github.com/acme/docs', branch: 'main' });
  assert.deepEqual(git.value.credentials, { token: 'DOCS_TOKEN' });
  const ssh = entryOf(
    { plugin: 'git-markdown', id: 'docs', owns: ['/docs'], repository: 'git@github.com:acme/docs.git' },
    undefined,
  );
  assert.match(ssh.problem, /Use the https address; Foliwake reads over HTTPS with a token/);
  const drupal = entryOf(
    {
      plugin: 'drupal',
      id: 'news',
      owns: ['/articles'],
      'base-url': 'https://cms.example.org',
      language: ['en', 'es'],
    },
    undefined,
  );
  assert.deepEqual(drupal.value.settings, {
    baseUrl: 'https://cms.example.org',
    languages: [{ langcode: 'en' }, { langcode: 'es' }],
  });
  assert.match(entryOf({ plugin: 'notion', id: 'n', owns: ['/n'] }, undefined).problem, /--plugin must be one of/);
});
