// The addresses for the old operations of a site (src/admin/operation-details.ts), with a stand-in for the process that
// does the work: what is answered, when, and how it ends with the server.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { OperationDetails } from '../../dist/admin/operation-details.js';

const BODY = { choice: 'remove', seen: 'abc', scannedAt: '2027-01-01T00:00:00.000Z' };
const ended = (more = {}) => ({ state: 'ended', cleaning: { approved: 90, ended: 'done', reason: null, ...more } });
const site = { id: 'docs', stateDir: '/nowhere', dbPath: '/nowhere/publisher.sqlite', storageTarget: null };

let details;
let asked;
let answer;
beforeEach(() => {
  asked = [];
  details = new OperationDetails('config.json', async (request, signal, onApproved) => {
    asked.push(request);
    return answer({ onApproved, signal });
  });
});

const api = (method, rest, body = {}) => details.api({ method, rest, site, principal: 'user:owner' }, body);
const post = (body = BODY) => api('POST', '/decision', body);
const codeOf = (code) => (error) => error.code === code;

test('the numbers come from the process; a decision takes what was shown and the account of the session', async () => {
  answer = () => ({ seen: 'abc' });
  assert.deepEqual(await api('GET', '/numbers'), [200, { seen: 'abc' }]);
  answer = () => ({ obstacle: { operation: null, detail: 'somebody uses the database' } });
  await assert.rejects(api('GET', '/numbers'), codeOf('OPERATION_DETAILS_BLOCKED'));
  asked.pop();
  answer = () => ended();
  assert.deepEqual(await post({ ...BODY, by: 'somebody else' }), [200, { approved: true }]);
  assert.deepEqual(asked[1].task, { kind: 'decide', decision: { ...BODY, by: 'user:owner' } });
});

test('the answer comes with the approval; until the removal ends, the view says so and nobody else decides', async () => {
  let finish;
  answer = ({ onApproved }) => {
    onApproved();
    return new Promise((resolve) => {
      finish = () => resolve(ended({ ended: 'busy' }));
    });
  };
  assert.deepEqual(await post(), [200, { approved: true }]);
  assert.equal((await api('GET', ''))[1].isRemoving, true);
  await assert.rejects(post(), codeOf('OPERATION_DETAILS_BUSY'));
  finish();
  await details.stop();
  assert.equal((await api('GET', ''))[1].isRemoving, false);
});

test('that everything is kept removes nothing, and is never told as a removal', async () => {
  let shown;
  answer = async ({ onApproved }) => {
    onApproved();
    [, shown] = await api('GET', '');
    return ended({ approved: 'forever' });
  };
  await post({ ...BODY, choice: 'keep' });
  await details.stop();
  assert.equal(shown.isRemoving, false);
});

test('refusals: changed, blocked, busy, and a server that stops', async () => {
  const blocker = { operation: 'co_1', detail: 'sync is not finished (running)' };
  for (const [result, code, text] of [
    [{ state: 'changed' }, 'OPERATION_DETAILS_CHANGED', /Nothing was done/],
    [ended({ approved: null, ended: 'setting-changed' }), 'OPERATION_DETAILS_CHANGED', /Nothing was done/],
    [{ state: 'blocked', blocker }, 'OPERATION_DETAILS_BLOCKED', /operation co_1: sync is not finished/],
    [ended({ approved: null, ended: 'busy', reason: 'the site is busy' }), 'OPERATION_DETAILS_REFUSED', /is busy/],
    [null, 'OPERATION_DETAILS_STOPPED', /server stops/],
  ]) {
    answer = () => result;
    await assert.rejects(post(), (error) => error.status === 409 && error.code === code && text.test(error.message));
  }
});

test('a process that fails is said in the log, not to the browser; the next decision is taken', async () => {
  const log = mock.method(console, 'error', () => {});
  answer = () => {
    throw new Error('/secret/path');
  };
  await assert.rejects(post(), (error) => error.status === 500 && !error.message.includes('secret'));
  assert.match(log.mock.calls[0].arguments[0], /secret/);
  log.mock.restore();
  answer = () => ended();
  assert.deepEqual(await post(), [200, { approved: true }]);
});

test('a decision that is not whole, and an address that is none', async () => {
  for (const body of [{}, null, { ...BODY, choice: 'all' }, { ...BODY, seen: 1 }, { ...BODY, scannedAt: undefined }]) {
    await assert.rejects(post(body), codeOf('BAD_REQUEST'));
  }
  await assert.rejects(api('POST', ''), codeOf('NOT_FOUND'));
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
