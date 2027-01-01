import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { expectFailure, navigate } from './redirects-errors.js';

test('navigation errors and unrelated failures are reported, even with the same status or endpoint', async () => {
  const page = new EventEmitter();
  const problems = [];
  const url = 'https://example.org/api/rpc/redirects.list?input=one';
  const other = url.replace('one', 'two');
  const request = { url: () => url };
  const resource = (status) => 'Failed to load resource: the server responded with a status of ' + status;
  const abort = 'Failed to load resource: net::ERR_ABORTED';
  function log(url, text) {
    page.emit('console', { type: () => 'error', text: () => text, location: () => ({ url }) });
  }
  await navigate(page, problems, () => {
    page.emit('pageerror', { stack: 'before sign-in' });
    log(other, resource(500));
  });
  assert.deepEqual(problems, ['before sign-in', `${other} ${resource(500)}`]);
  expectFailure(page, request, 422);
  expectFailure(page, request, 'net::ERR_ABORTED');
  log(url, resource(500));
  log(other, resource(422));
  log(other, abort);
  log(url, 'Failed to load resource: net::ERR_FAILED');
  log(url, 'unexpected status of 422');
  assert.equal(problems.length, 7);
  log(url, resource(422));
  log(url, abort);
  assert.equal(problems.length, 7);
  log(url, resource(422));
  log(url, abort);
  assert.equal(problems.length, 9);
});
