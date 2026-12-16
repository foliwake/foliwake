// File system errors in texts that leave the server: told by their code and the call that failed, never by what they
// quote. A quoted name may hold anything, so nothing after its first quote is trusted.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { resultMessage } from '../../dist/admin/job-messages.js';
import { messageText } from '../../dist/admin/message-text.js';
import { messageScrub } from '../../dist/core/message-scrub.js';
import { scrubberFor } from '../../dist/core/scrub.js';
import { shownText } from '../../dist/integration/shown-texts.js';
import { configureLogging } from '../../dist/observability/logging.js';

const values = {
  codeRoot: '/work/site',
  stateDir: "/mount/Clients' Acme",
  roots: ['/mount/Acme "pages" (old)'],
  words: ['bucket-7', 'a', null],
};
const RULES = {
  core: messageScrub(scrubberFor({ ...values, words: ['bucket-7'] })),
  'core, with a word that is in every text': messageScrub(scrubberFor(values)),
  dashboard: (text) => messageText(text, values),
  integration: (text) => shownText(text, { ...values, words: ['bucket-7'] }),
};
const SHOWN = 'EACCES: permission denied, open';
const PRIVATE = /Acme|Clients|private|pages|site\b|state|tmp|<path>|\.json/;

/** What the file system can quote after `, open `: each once held a private name that came through. */
const OPERANDS = {
  'an apostrophe before a blank': "'/mount/Clients' Acme/private.json'",
  'an apostrophe in a word': "'/mount/Client's Acme/private.json'",
  'an apostrophe before a full stop': "'/mount/Clients'. Acme/private.json'",
  'other quotes and brackets': `'/mount/Acme "pages" (old)/private \`x\`.json'`,
  blanks: "'/elsewhere/Client Acme/private.json'",
  'a line break in a name': "'/elsewhere/Client\nAcme/private.json'",
  'a relative name': "'Client Acme/private.json'",
  'the label of the site': "'<site>/Client Acme/private.json'",
  'the label of the state folder': "'<state>/Client Acme/private.json'",
  'the label of the temporary folder': "'<tmp>/Client Acme/private.json'",
  'a folder of the site': "'/work/site/Client Acme/private.json'",
  'a drive path': "'C:\\Clients\\Acme private.json'",
  'no quotes at all': '/elsewhere/Client Acme/private.json',
  'more lines': "'/elsewhere/Acme'\n    at open (/work/Client Acme/private.js:1:2)",
  'another error after it': "'/a/Acme'; ENOENT: no such file or directory, stat '/b/Client Acme'",
};

for (const [name, rule] of Object.entries(RULES)) {
  if (name.startsWith('core,')) continue;
  describe(`a file system error in an answer (${name})`, () => {
    for (const [what, operand] of Object.entries(OPERANDS)) {
      test(`with ${what}: only its code and the call are told`, () => {
        assert.equal(rule(`${SHOWN} ${operand}`), SHOWN);
        const within = rule(`The sync failed (${SHOWN} ${operand}). Try again.`);
        assert.equal(within, `The sync failed (${SHOWN}`, 'where the error ends cannot be told');
      });
    }

    test('two operands', () => {
      const copy = "ENOSPC: no space left on device, copyfile '/mount/Clients' Acme/x.md' -> '/work/It's Acme/x.md'";
      assert.equal(rule(`Failed: ${copy}`), 'Failed: ENOSPC: no space left on device, copyfile');
    });

    test('without an operand the rest of the text stays', () => {
      const text = 'Failed (EIO: i/o error, read). EMFILE: too many open files; try again.';
      assert.equal(rule(text), text);
      assert.equal(rule(`EIO: i/o error, read. ${SHOWN} '/x/Acme'`), `EIO: i/o error, read. ${SHOWN}`);
    });

    test('what is not known of an error is not told', () => {
      assert.equal(rule("EACCES: permission denied, acme '/x'"), 'EACCES: permission denied');
      assert.equal(rule("EACCES: Acme's own words '/x'"), 'EACCES: permission denied');
      assert.equal(rule("UNKNOWN: unknown error, open 'C:\\Acme x'"), 'UNKNOWN: unknown error, open');
    });

    test('words that only look like one are left alone', () => {
      for (const text of [
        'ERROR: see docs/a.md',
        'EXAMPLE: one two',
        'REFERENCE_UNKNOWN: no such name',
        'UNKNOWN: x',
      ]) {
        assert.equal(rule(text), text);
      }
    });
  });
}

test('it comes before every other rule: a private word inside the text of the error does not hide it', () => {
  const rule = RULES['core, with a word that is in every text'];
  assert.doesNotMatch(rule(`${SHOWN} '/elsewhere/Client Acme/private.json'`), PRIVATE);
});

test('core writes what it hid to the log, once, under the rule of the log', () => {
  const lines = [];
  configureLogging({ format: 'text', write: (line) => lines.push(line) });
  try {
    const text = `${SHOWN} '/work/site/content/seen-once.md' in bucket-7`;
    for (let time = 0; time < 3; time += 1) assert.equal(RULES.core(text), SHOWN);
  } finally {
    configureLogging();
  }
  assert.equal(lines.length, 1, lines.join(''));
  assert.match(lines[0], /EACCES: permission denied, open '<path>' in <hidden>/);
});

test('a job of the dashboard shows the code and the call, and the log has the words', () => {
  const lines = [];
  configureLogging({ format: 'text', write: (line) => lines.push(line) });
  const job = { id: 'j1', site: 's1', kind: 'publish' };
  try {
    const message = `Rejected: ${SHOWN} '/work/site/Client page.md'`;
    const shown = resultMessage({ code: 'PUBLISH_PRECOMMIT_REJECTED', state: 'failed', message }, job, values);
    assert.equal(shown, `Rejected: ${SHOWN}`);
    assert.equal(resultMessage({ code: null, state: 'noop' }, job, values), 'noop');
  } finally {
    configureLogging();
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /publish job j1 of site s1: Rejected: EACCES: permission denied, open '/);
});

test('two jobs with the same error have a line of the log each', () => {
  const lines = [];
  configureLogging({ format: 'text', write: (line) => lines.push(line) });
  const result = { code: 'PUBLISH_PRECOMMIT_REJECTED', state: 'failed', message: `${SHOWN} '/work/site/two jobs.md'` };
  const jobs = [
    { id: 'j2', site: 's1', kind: 'publish' },
    { id: 'j3', site: 's2', kind: 'preview' },
  ];
  try {
    for (const job of jobs) assert.equal(resultMessage(result, job, values), SHOWN);
  } finally {
    configureLogging();
  }
  assert.equal(lines.length, 2, lines.join(''));
  assert.match(lines[0], /publish job j2 of site s1: EACCES/);
  assert.match(lines[1], /preview job j3 of site s2: EACCES/);
});
