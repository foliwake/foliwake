// The site-ID hint of the setup page (admin-ui/src/screens/setup/site-id-hint.ts): the one rule a typed ID
// breaks, from the rules the server serves, and the rules in one line under the field.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { siteIdRules } from '../../dist/sites/site-id.js';
import { importSource } from './ts-source.js';

const { idHint, idRulesLine } = await importSource('screens/setup/site-id-hint.ts');

const created = siteIdRules({ previewDomain: 'preview.example.com' }, true);
const managed = siteIdRules({ previewDomain: 'preview.example.com' });
const plain = siteIdRules(null);

describe('site-ID hint', () => {
  test('a site this server creates: up to 12 characters, a letter first, single inner hyphens', () => {
    assert.equal(idRulesLine(created), created.summary);
    assert.match(created.summary, /Up to 12 characters/);
    assert.equal(idHint('docs-2', created, true, false), undefined);
    assert.equal(idHint('documentation1', created, true, false), 'Use at most 12 characters (now 14).');
    assert.equal(idHint('2docs', created, true, false), 'Start with a lowercase letter.');
    assert.equal(idHint('my--docs', created, true, false), 'Use single hyphens only.');
    assert.equal(idHint('docs-', created, true, false), 'End with a letter or a digit.');
    assert.equal(idHint('Docs', created, true, false), 'Use only lowercase letters a–z, digits 0–9 and hyphens.');
  });

  test('every hint agrees with the served pattern', () => {
    for (const id of ['a', 'docs-2', 'documentation1', '2docs', 'my--docs', 'docs-', 'd_s', '-a']) {
      const valid = new RegExp(created.pattern).test(id);
      assert.equal(idHint(id, created, true, false) === undefined, valid, id);
    }
  });

  test('a configuration-file site: 40 characters; 12 and single hyphens only to keep branch previews', () => {
    assert.equal(idHint('2docs', plain, false, false), undefined, 'a digit may start it');
    assert.equal(idHint('-docs', plain, false, false), 'Start with a lowercase letter or a digit.');
    assert.equal(idHint('a'.repeat(41), plain, false, false), 'Use at most 40 characters (now 41).');
    const long = 'documentation';
    assert.match(
      idHint(long, managed, true, false),
      /^Use at most 12 characters to keep branch preview addresses, or turn/,
    );
    assert.equal(idHint(long, managed, true, true), undefined, 'branch previews off');
    assert.match(idHint('my--docs', managed, true, false), /^Use single hyphens only to keep branch preview addresses/);
    assert.match(idRulesLine(managed), /up to 40 without them/);
  });

  test('no rules yet: no hint; an empty ID asks for one', () => {
    assert.equal(idHint('x', null, false, false), undefined);
    assert.equal(idHint('', plain, false, false), 'Enter a site ID.');
  });
});
