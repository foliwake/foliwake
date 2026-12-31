// The addresses for the old operations of a site (src/admin/operation-details.ts), with a stand-in for the process that
// does the work: what is answered, when, how requests share processes, and how it ends with the server.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { setImmediate as soon } from 'node:timers/promises';

import { OperationDetails } from '../../dist/admin/operation-details.js';

const FIRST_ID = '0'.repeat(32);
const BODY = { id: FIRST_ID, choice: 'remove', seen: 'abc', basis: 'def', scannedAt: '2027-01-01T00:00:00.000Z' };
let submissions = 0;
/** The same choice, made anew. */
const another = (more = {}) => ({ ...BODY, id: String(++submissions).padStart(32, '0'), ...more });
const ended = (more = {}) => ({ state: 'ended', cleaning: { approved: 90, ended: 'done', reason: null, ...more } });
const siteOf = (id) => ({ id, stateDir: '/nowhere', dbPath: '/nowhere/publisher.sqlite', storageTarget: null });
const session = { id: 'session-1', grant: { principal: 'user:owner' } };

let details;
let asked;
let answer;
let isOwner;
beforeEach(() => {
  asked = [];
  isOwner = async () => true;
  details = new OperationDetails({
    configFile: 'config.json',
    isOwner: (id) => isOwner(id),
    run: async (request, signal, parent) => {
      asked.push(request);
      return answer({ ...parent, signal, request });
    },
  });
});

const api = (method, rest, body = {}, site = 'docs') =>
  details.api({ method, rest, site: siteOf(site), session }, body);
const numbers = (site) => api('POST', '/numbers', {}, site);
const post = (body = another(), site = 'docs') => api('POST', '/decision', body, site);
const decision = async () => (await api('GET', ''))[1].decision;
const codeOf = (code) => (error) => error.code === code;

/** An answer that comes when `finish` is called with it. */
function held() {
  const waiting = [];
  answer = () => new Promise((resolve) => waiting.push(resolve));
  return { finish: (result) => waiting.shift()(result) };
}

test('the numbers come from the process; a decision takes what was shown and the account of the session', async () => {
  answer = () => ({ seen: 'abc' });
  assert.deepEqual(await numbers(), [200, { seen: 'abc' }]);
  answer = () => ({ obstacle: { operation: null, detail: 'somebody uses the database' } });
  await assert.rejects(numbers(), codeOf('OPERATION_DETAILS_BLOCKED'));
  asked.pop();
  answer = () => ended();
  assert.deepEqual(await post({ ...BODY, by: 'somebody else' }), [200, { approved: true }]);
  assert.deepEqual(asked[1].task, { kind: 'decide', decision: { ...BODY, by: 'user:owner' } });
});

test('several readings of a site at once are one process; the next one is a new reading', async () => {
  const { finish } = held();
  const readings = [numbers(), numbers(), numbers()];
  await soon();
  assert.equal(asked.length, 1);
  finish({ seen: 'abc' });
  assert.deepEqual(await Promise.all(readings), Array(3).fill([200, { seen: 'abc' }]));
  const later = numbers();
  await soon();
  assert.equal(asked.length, 2);
  finish({ seen: 'def' });
  assert.deepEqual(await later, [200, { seen: 'def' }]);
});

test('readings of many sites are two processes at a time', async () => {
  const { finish } = held();
  const readings = ['a', 'b', 'c'].map(numbers);
  await soon();
  assert.deepEqual(
    asked.map(({ site }) => site),
    ['a', 'b'],
  );
  finish({ seen: 'a' });
  await soon();
  assert.equal(asked.length, 3);
  finish({ seen: 'b' });
  finish({ seen: 'c' });
  await Promise.all(readings);
});

test('a decision waits for the reading that runs; while it runs, nothing else begins at its site', async () => {
  const { finish } = held();
  const reading = numbers();
  const deciding = post();
  await soon();
  assert.deepEqual(
    asked.map(({ task }) => task.kind),
    ['show'],
  );
  await assert.rejects(numbers(), codeOf('OPERATION_DETAILS_BUSY'));
  await assert.rejects(post(), codeOf('OPERATION_DETAILS_BUSY'));
  finish({ seen: 'abc' });
  await reading;
  await soon();
  await assert.rejects(numbers(), codeOf('OPERATION_DETAILS_BUSY'));
  assert.deepEqual(
    asked.map(({ task }) => task.kind),
    ['show', 'decide'],
  );
  finish(ended());
  await deciding;
});

test('the server keeps what runs: asked, approved with the answer, and how it ended', async () => {
  let approve;
  let finish;
  answer = ({ onApproved }) => {
    approve = onApproved;
    return new Promise((resolve) => {
      finish = () => resolve(ended({ ended: 'busy' }));
    });
  };
  assert.equal(await decision(), null);
  const deciding = post(BODY);
  await soon();
  const { since, ...known } = await decision();
  assert.deepEqual(known, { id: FIRST_ID, choice: 'remove', step: 'asked', end: null });
  assert.ok(Date.now() - Date.parse(since) < 10_000);
  approve();
  assert.deepEqual(await deciding, [200, { approved: true }]);
  assert.equal((await decision()).step, 'approved');
  await assert.rejects(post(), codeOf('OPERATION_DETAILS_BUSY'));
  finish();
  await details.stop();
  const { step, end } = await decision();
  assert.deepEqual([step, end.isApproved, end.text], ['ended', true, null]);
});

test('refusals: changed, blocked, busy, no right any more, no such site; the server keeps the reason', async () => {
  const blocker = { operation: 'co_1', detail: 'sync is not finished (running)' };
  for (const [result, status, code, text] of [
    [{ state: 'changed' }, 409, 'OPERATION_DETAILS_CHANGED', /Nothing was done/],
    [ended({ approved: null, ended: 'setting-changed' }), 409, 'OPERATION_DETAILS_CHANGED', /Nothing was done/],
    [{ state: 'blocked', blocker }, 409, 'OPERATION_DETAILS_BLOCKED', /operation co_1: sync is not finished/],
    [ended({ approved: null, ended: 'busy', reason: 'the site is busy' }), 409, 'OPERATION_DETAILS_REFUSED', /is busy/],
    [ended({ approved: null, ended: 'not-allowed' }), 403, 'OPERATION_DETAILS_NOT_ALLOWED', /may not decide/],
    [null, 404, 'SITE_NOT_FOUND', /not configured/],
  ]) {
    answer = () => result;
    let message;
    await assert.rejects(post(), (error) => {
      message = error.message;
      return error.status === status && error.code === code && text.test(message);
    });
    const { end } = await decision();
    assert.deepEqual([end.isApproved, end.text], [false, message]);
  }
});

test('the right of the account is looked up when the process asks, by the session', async () => {
  const lookups = [];
  let isStill;
  isOwner = async (id) => {
    lookups.push(id);
    return isStill;
  };
  const answers = [];
  answer = async ({ mayApprove }) => {
    assert.deepEqual(lookups, []);
    for (isStill of [true, false]) answers.push(await mayApprove());
    return ended({ approved: null, ended: 'not-allowed' });
  };
  await assert.rejects(post(), codeOf('OPERATION_DETAILS_NOT_ALLOWED'));
  assert.deepEqual(
    [answers, lookups],
    [
      [true, false],
      ['session-1', 'session-1'],
    ],
  );
});

test('a process that fails is said in the log, not to the browser; the next decision is taken', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  answer = () => {
    throw new Error('/secret/path');
  };
  await assert.rejects(post(), (error) => error.status === 500 && !error.message.includes('secret'));
  assert.match((await decision()).end.text, /Nothing was done/);
  assert.match(log.mock.calls[0].arguments[0], /secret/);
  answer = () => ended();
  assert.deepEqual(await post(), [200, { approved: true }]);
});

test('the same submission again: the answer of the first, also while it runs, and nothing is done again', async () => {
  const { finish } = held();
  const both = [post(BODY), post(BODY)];
  await soon();
  finish(ended());
  assert.deepEqual(await Promise.all(both), Array(2).fill([200, { approved: true }]));
  const later = post(); // it takes the place of the first on the page
  await soon();
  finish(ended());
  await later;
  assert.deepEqual(await post(BODY), [200, { approved: true }]);
  assert.equal(asked.length, 2);
  await assert.rejects(post({ ...BODY, choice: 'keep' }), codeOf('OPERATION_DETAILS_OTHER_SUBMISSION'));
  const [, { decision: known }] = await api('GET', `/decisions/${FIRST_ID}`);
  assert.deepEqual([known.step, known.end.isApproved], ['ended', true]);
  assert.deepEqual(await api('GET', '/decisions/none'), [200, { decision: null }]);
});

test('a refused submission again: the same refusal', async () => {
  answer = () => ({ state: 'changed' });
  await assert.rejects(post(BODY), codeOf('OPERATION_DETAILS_CHANGED'));
  answer = () => ended();
  await assert.rejects(post(BODY), codeOf('OPERATION_DETAILS_CHANGED'));
  assert.equal(asked.length, 1);
});

test('a process that dies after the last yes, and an unreadable database: nobody claims an outcome', async (t) => {
  t.mock.method(console, 'error', () => {});
  const dbPath = import.meta.filename; // no database
  answer = async ({ mayApprove }) => {
    await mayApprove();
    site.dbPath = dbPath;
    throw new Error('killed');
  };
  const site = siteOf('docs');
  const deciding = details.api({ method: 'POST', rest: '/decision', site, session }, another());
  await assert.rejects(deciding, codeOf('OPERATION_DETAILS_UNKNOWN'));
  const { end } = await decision();
  assert.equal(end.isApproved, null);
  assert.doesNotMatch(end.text, /Nothing was done/);
});

test('a process that dies after the last yes: the database says that nothing was approved', async (t) => {
  t.mock.method(console, 'error', () => {});
  answer = async ({ mayApprove }) => {
    await mayApprove();
    throw new Error('killed');
  };
  await assert.rejects(post(), (error) => error.code === 'INTERNAL' && /Nothing was done/.test(error.message));
});

test('how a decision ended is told for a day', async (t) => {
  answer = () => ({ state: 'changed' });
  await assert.rejects(post(), codeOf('OPERATION_DETAILS_CHANGED'));
  assert.notEqual(await decision(), null);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 25 * 60 * 60 * 1000);
  assert.equal(await decision(), null);
});

test('a decision that is not whole, and an address that is none', async () => {
  for (const body of [
    {},
    null,
    { ...BODY, choice: 'all' },
    { ...BODY, seen: 1 },
    { ...BODY, scannedAt: undefined },
    { ...BODY, basis: null },
    { ...BODY, id: 'short' },
  ]) {
    await assert.rejects(post(body), codeOf('BAD_REQUEST'));
  }
  await assert.rejects(api('POST', ''), codeOf('NOT_FOUND'));
  await assert.rejects(api('GET', '/numbers'), codeOf('NOT_FOUND'));
  assert.deepEqual(asked, []);
});

test('the end of the server ends a removal, and waits for it', async () => {
  let isEnded = false;
  answer = async ({ onApproved, signal }) => {
    onApproved();
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    isEnded = true;
    return null;
  };
  await post();
  await details.stop();
  assert.equal(isEnded, true);
});

test('the end of the server before the approval: no yes is given, and that nothing was done is certain', async () => {
  let isAllowed;
  answer = async ({ mayApprove, signal }) => {
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    isAllowed = await mayApprove();
    return null;
  };
  const refused = assert.rejects(post(), codeOf('OPERATION_DETAILS_STOPPED'));
  await soon();
  await details.stop();
  await refused;
  assert.equal(isAllowed, false);
});
