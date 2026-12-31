// The addresses for the old operations of a site (src/admin/operation-details.ts), with a stand-in for the process that
// does the work: what is answered, when, how requests share processes, and how it ends with the server.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { setImmediate as soon } from 'node:timers/promises';

import { ApiError } from '../../dist/admin/errors.js';
import { OperationDetails } from '../../dist/admin/operation-details.js';

const HOUR_MS = 60 * 60 * 1000;
/** What the process shows; `seen` tells one reading from another. */
const shownAs = (seen) => ({
  seen,
  basis: `basis of ${seen}`,
  isOwnDatabase: true,
  report: { scannedAt: '2027-01-01T00:00:00.000Z' },
});
const ended = (more = {}) => ({ state: 'ended', cleaning: { approved: 90, ended: 'done', reason: null, ...more } });
const siteOf = (id) => ({ id, stateDir: '/nowhere', dbPath: '/nowhere/publisher.sqlite', storageTarget: null });
const session = { id: 'session-1', grant: { principal: 'user:owner', installation: true } };

let details;
let asked;
let answer;
let isOwner;
/** The site as it is configured at the moment. */
let siteNow;
beforeEach(() => {
  asked = [];
  isOwner = async () => true;
  siteNow = siteOf;
  details = new OperationDetails({
    configFile: 'config.json',
    siteOf: async (id) => siteNow(id),
    isOwner: (id) => isOwner(id),
    run: async (request, signal, parent) => {
      asked.push(request);
      return answer({ ...parent, signal, request });
    },
  });
});

const api = (method, rest, body = {}, site = 'docs') => details.api({ method, rest, site, session }, body);
const numbers = (site) => api('POST', '/numbers', {}, site);
const send = (body, site = 'docs') => api('POST', '/decision', body, site);

/** Reads the numbers at once, whatever the process answers otherwise, and leaves no trace of that. */
async function shownId(site = 'docs') {
  const usual = answer;
  answer = () => shownAs('abc');
  const [, { id }] = await numbers(site);
  answer = usual;
  asked.pop();
  return id;
}

/** A choice about numbers that were read for it. */
const post = async (choice = 'remove') => send({ id: await shownId(), choice });
const decision = async () => (await api('GET', ''))[1].decision;
const codeOf = (code) => (error) => error.code === code;

/** An answer that comes when `finish` is called with it. */
function held() {
  const waiting = [];
  answer = () => new Promise((resolve) => waiting.push(resolve));
  return { finish: (result) => waiting.shift()(result) };
}

test('the numbers come from the process; a decision is about them and by the account of the session', async () => {
  answer = () => shownAs('abc');
  const [status, { id, ...shown }] = await numbers();
  const { seen, basis, report, isOwnDatabase } = shownAs('abc');
  assert.deepEqual([status, shown], [200, { basis, report, isOwnDatabase }]);
  answer = () => ({ obstacle: { operation: null, detail: 'somebody uses the database' } });
  await assert.rejects(numbers(), codeOf('OPERATION_DETAILS_BLOCKED'));
  asked.pop();
  answer = () => ended();
  const forged = { seen: 'other', basis: 'other', by: 'somebody else' };
  assert.deepEqual(await send({ id, choice: 'remove', ...forged }), [200, { approved: true }]);
  const decision = { id, choice: 'remove', by: 'user:owner', seen, basis, scannedAt: report.scannedAt };
  assert.deepEqual(asked[1].task, { kind: 'decide', decision });
});

test('several readings of a site at once are one process, each with its own ID; the next is a new one', async () => {
  const { finish } = held();
  const readings = [numbers(), numbers(), numbers()];
  await soon();
  assert.equal(asked.length, 1);
  finish(shownAs('abc'));
  const found = (await Promise.all(readings)).map(([, shown]) => shown);
  assert.equal(new Set(found.map(({ id }) => id)).size, 3);
  assert.equal(new Set(found.map(({ basis }) => basis)).size, 1);
  const later = numbers();
  await soon();
  assert.equal(asked.length, 2);
  finish(shownAs('def'));
  assert.equal((await later)[1].basis, 'basis of def');
});

test('readings of many sites are two processes at a time', async () => {
  const { finish } = held();
  const readings = ['a', 'b', 'c'].map(numbers);
  await soon();
  assert.deepEqual(
    asked.map(({ site }) => site),
    ['a', 'b'],
  );
  finish(shownAs('a'));
  await soon();
  assert.equal(asked.length, 3);
  finish(shownAs('b'));
  finish(shownAs('c'));
  await Promise.all(readings);
});

test('a decision waits for the reading that runs; while it runs, nothing else begins at its site', async () => {
  const [id, another] = [await shownId(), await shownId()];
  const { finish } = held();
  const reading = numbers();
  const deciding = send({ id, choice: 'remove' });
  await soon();
  assert.deepEqual(
    asked.map(({ task }) => task.kind),
    ['show'],
  );
  await assert.rejects(numbers(), codeOf('OPERATION_DETAILS_BUSY'));
  await assert.rejects(send({ id: another, choice: 'keep' }), codeOf('OPERATION_DETAILS_BUSY'));
  finish(shownAs('abc'));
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
  const [id, another] = [await shownId(), await shownId()];
  const deciding = send({ id, choice: 'remove' });
  await soon();
  const { since, ...known } = await decision();
  assert.deepEqual(known, { choice: 'remove', step: 'asked', end: null });
  assert.ok(Date.now() - Date.parse(since) < 10_000);
  approve();
  assert.deepEqual(await deciding, [200, { approved: true }]);
  assert.equal((await decision()).step, 'approved');
  await assert.rejects(send({ id: another, choice: 'keep' }), codeOf('OPERATION_DETAILS_BUSY'));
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

describe('an ID is good for one decision', () => {
  const outcome = async (id, choice = 'remove') => (await api('GET', `/decisions/${id}/${choice}`))[1].decision;

  test('sent again: the answer of the first, also while it runs, and nothing is done again', async () => {
    const id = await shownId();
    const { finish } = held();
    const both = [send({ id, choice: 'remove' }), send({ id, choice: 'remove' })];
    await soon();
    assert.equal((await outcome(id)).step, 'asked');
    finish(ended());
    assert.deepEqual(await Promise.all(both), Array(2).fill([200, { approved: true }]));
    assert.deepEqual(await send({ id, choice: 'remove' }), [200, { approved: true }]);
    assert.equal((await outcome(id)).end.isApproved, true);
    assert.equal(asked.length, 1);
  });

  test('a refusal uses it up: it never becomes an approval', async () => {
    const id = await shownId();
    answer = () => ({ state: 'changed' });
    await assert.rejects(send({ id, choice: 'remove' }), codeOf('OPERATION_DETAILS_CHANGED'));
    answer = () => ended();
    await assert.rejects(send({ id, choice: 'remove' }), codeOf('OPERATION_DETAILS_CHANGED'));
    assert.equal(asked.length, 1);
  });

  test('also the refusal while another decision runs, of numbers that are too old, or of another place', async (t) => {
    const [first, busy, old, moved] = [await shownId(), await shownId(), await shownId(), await shownId()];
    const { finish } = held();
    const running = send({ id: first, choice: 'remove' });
    await assert.rejects(send({ id: busy, choice: 'keep' }), codeOf('OPERATION_DETAILS_BUSY'));
    await soon();
    finish(ended());
    await running;
    siteNow = (id) => ({ ...siteOf(id), storageTarget: 'another' });
    await assert.rejects(send({ id: moved, choice: 'keep' }), codeOf('OPERATION_DETAILS_CHANGED'));
    siteNow = siteOf;
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now + HOUR_MS + 1);
    await assert.rejects(send({ id: old, choice: 'keep' }), codeOf('OPERATION_DETAILS_CHANGED'));
    clock.mock.restore();
    for (const id of [busy, old, moved])
      await assert.rejects(send({ id, choice: 'keep' }), /Nothing was done|carried out/);
    assert.equal(asked.length, 1);
  });

  test('an account without authority, a site that cannot be resolved: refused, and so for good', async (t) => {
    const [first, second, third] = [await shownId(), await shownId(), await shownId()];
    answer = () => ended();
    session.grant.installation = false;
    t.after(() => (session.grant.installation = true));
    await assert.rejects(send({ id: first, choice: 'remove' }), codeOf('INSTALLATION_REQUIRED'));
    session.grant.installation = true;
    siteNow = () => {
      throw new ApiError(422, 'SITE_UNRESOLVED', 'It cannot be resolved.');
    };
    await assert.rejects(send({ id: second, choice: 'remove' }), codeOf('SITE_UNRESOLVED'));
    const log = t.mock.method(console, 'error', () => {});
    siteNow = () => {
      throw new Error('/secret/path');
    };
    await assert.rejects(send({ id: third, choice: 'remove' }), codeOf('INTERNAL'));
    assert.match(log.mock.calls[0].arguments[0], /secret/);
    siteNow = siteOf;
    for (const [id, code] of [
      [first, 'INSTALLATION_REQUIRED'],
      [second, 'SITE_UNRESOLVED'],
      [third, 'INTERNAL'],
    ]) {
      await assert.rejects(send({ id, choice: 'remove' }), codeOf(code));
      assert.equal((await outcome(id)).end.isApproved, false);
    }
    assert.deepEqual(asked, []);
  });

  test('of another account, site, choice or process: nothing is begun, nothing is told', async () => {
    const id = await shownId();
    answer = () => ended();
    const stranger = { id: 'session-2', grant: { principal: 'user:other', installation: true } };
    const byStranger = (method, rest, body) => details.api({ method, rest, site: 'docs', session: stranger }, body);
    const unknown = codeOf('OPERATION_DETAILS_UNKNOWN');
    await assert.rejects(byStranger('POST', '/decision', { id, choice: 'remove' }), unknown);
    await assert.rejects(send({ id, choice: 'remove' }, 'other-site'), unknown);
    await assert.rejects(send({ id: '0'.repeat(32), choice: 'remove' }), unknown);
    assert.deepEqual(asked, []);
    await send({ id, choice: 'remove' });
    await assert.rejects(send({ id, choice: 'keep' }), unknown);
    assert.equal(await outcome(id, 'keep'), null);
    assert.deepEqual(await byStranger('GET', `/decisions/${id}/remove`), [200, { decision: null }]);
    assert.equal(asked.length, 1);
  });
});

test('a process that dies after the last yes: nobody claims that nothing was done', async (t) => {
  t.mock.method(console, 'error', () => {});
  answer = async ({ mayApprove }) => {
    await mayApprove();
    throw new Error('killed');
  };
  await assert.rejects(post(), codeOf('OPERATION_DETAILS_UNKNOWN'));
  const { end } = await decision();
  assert.equal(end.isApproved, null);
  assert.doesNotMatch(end.text, /Nothing was done/);
});

test('a refusal after the last yes, and a database that cannot be read: not known either', async () => {
  const site = siteOf('docs');
  siteNow = () => site;
  const id = await shownId();
  answer = async ({ mayApprove }) => {
    await mayApprove();
    site.dbPath = import.meta.filename; // no database
    return { state: 'changed' };
  };
  await assert.rejects(send({ id, choice: 'remove' }), codeOf('OPERATION_DETAILS_UNKNOWN'));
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
  for (const body of [{}, null, { id: 'a', choice: 'all' }, { choice: 'keep' }, { id: 1, choice: 'keep' }]) {
    await assert.rejects(send(body), codeOf('BAD_REQUEST'));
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
  const id = await shownId();
  const refused = assert.rejects(send({ id, choice: 'remove' }), codeOf('OPERATION_DETAILS_STOPPED'));
  await soon();
  await details.stop();
  await refused;
  assert.equal(isAllowed, false);
});
