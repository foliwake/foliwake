// What a client sees when an operation fails: CoreError, in the tRPC error data.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fetchRequestHandler } from '@trpc/server/adapters/fetch';

import { createOperatorCaller, toCoreFailure } from '../../dist/core/index.js';
import { coreRouter } from '../../dist/core/router.js';
import { ConfigError } from '../../dist/sites/config.js';
import { SiteBindingError } from '../../dist/sites/binding.js';
import { RepositoryError } from '../../dist/sites/repository.js';
import { StoreError } from '../../dist/store/errors.js';
import { BUCKET, coreErrorOf, fakeRuntime } from './helpers.js';

const failing = (error) => fakeRuntime({ status: () => { throw error; } });
const statusFailure = (error) => coreErrorOf(createOperatorCaller(failing(error).runtime).sites.status({ site: 'acme' }));

for (const [kind, code, trpcCode, retryable] of [
  ['unavailable', 'STORE_UNAVAILABLE', 'SERVICE_UNAVAILABLE', true],
  ['ambiguous', 'STORE_AMBIGUOUS', 'SERVICE_UNAVAILABLE', true],
  ['unsupported', 'STORE_UNSUPPORTED', 'SERVICE_UNAVAILABLE', false],
  ['integrity', 'STORE_INTEGRITY', 'INTERNAL_SERVER_ERROR', false],
  ['missing_bucket', 'STORE_MISSING', 'SERVICE_UNAVAILABLE', false],
]) {
  test(`a store failure (${kind}) has a fixed text: the engine's can name the bucket`, async () => {
    const original = new StoreError(kind, `Bucket ${BUCKET} at /srv/x failed`);
    const failure = await statusFailure(original);
    assert.equal(failure.code, trpcCode);
    assert.deepEqual([failure.coreError.code, failure.coreError.retryable], [code, retryable]);
    assert.doesNotMatch(failure.coreError.message, new RegExp(`${BUCKET}|/srv`));
    assert.equal(failure.cause, original, 'kept inside this process, for --debug');
  });
}

test('a store failure wrapped by the engine translates as a store failure', async () => {
  const failure = await statusFailure(new Error('outer', { cause: new StoreError('unavailable', `no ${BUCKET}`) }));
  assert.equal(failure.coreError.code, 'STORE_UNAVAILABLE');
});

test('a binding refusal keeps its code, without the bucket', async () => {
  const failure = await statusFailure(new SiteBindingError('SITE_BINDING_CONFLICT', `Bucket ${BUCKET} is bound to site "other".`));
  assert.equal(failure.code, 'CONFLICT');
  assert.equal(failure.coreError.code, 'SITE_BINDING_CONFLICT');
  assert.doesNotMatch(failure.coreError.message, new RegExp(BUCKET));
});

test('a code checkout refusal keeps its code, without the path or the remote', async () => {
  const failure = await statusFailure(new RepositoryError('CODE_REPOSITORY_MISMATCH', 'The checkout /home/me/site points at github.com/someone/else, but the site is bound to github.com/acme/site. Nothing was uploaded.')); // oss-scan: allow path-redaction test input
  assert.equal(failure.code, 'UNPROCESSABLE_CONTENT');
  assert.equal(failure.coreError.code, 'CODE_REPOSITORY_MISMATCH');
  assert.equal(failure.coreError.category, 'refused');
  assert.doesNotMatch(failure.coreError.message, /home\/me|someone|acme/);
});

test('a configuration problem has a fixed text: the engine’s can quote the endpoint, the bucket and the file', async () => {
  const original = new ConfigError('/srv/private/foliwake.config.json', [`same storage target http://store:8333/${BUCKET}`, 'invalid JSON: "secret-excerpt" is not valid']);
  const failure = await statusFailure(original);
  assert.equal(failure.coreError.code, 'SITE_CONFIG_INVALID');
  assert.doesNotMatch(JSON.stringify(failure.coreError), new RegExp(`${BUCKET}|srv|store:8333|secret-excerpt`));
  assert.equal(failure.cause, original, 'kept inside this process, for --debug');
});

test('a failure raised outside an operation maps the same way', () => {
  const failure = toCoreFailure(new ConfigError('/srv/x', [`bucket ${BUCKET}`]));
  assert.equal(failure.coreError.code, 'SITE_CONFIG_INVALID');
  assert.doesNotMatch(failure.message, new RegExp(`${BUCKET}|srv`));
});

test('a busy state database is BUSY and may be retried', async () => {
  const failure = await statusFailure(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }));
  assert.deepEqual([failure.code, failure.coreError.code, failure.coreError.retryable], ['TOO_MANY_REQUESTS', 'BUSY', true]);
});

test('anything else is INTERNAL and tells nothing', async () => {
  const original = new Error('cannot open /srv/state/publisher.sqlite');
  const failure = await statusFailure(original);
  assert.equal(failure.coreError.code, 'INTERNAL');
  assert.doesNotMatch(failure.coreError.message, /srv|sqlite/);
  assert.equal(failure.cause, original);
});

test('a failure while reading still closes the reader', async () => {
  const { runtime, calls } = failing(new StoreError('unavailable', 'down'));
  await coreErrorOf(createOperatorCaller(runtime).sites.status({ site: 'acme' }));
  assert.deepEqual(calls, { opened: 1, closed: 1 });
});

test('over HTTP the error data carries the CoreError, and no stack', async () => {
  const { runtime } = failing(new StoreError('unavailable', `no ${BUCKET}`));
  const response = await fetchRequestHandler({
    endpoint: '/rpc',
    req: new Request(`http://local/rpc/sites.status?input=${encodeURIComponent(JSON.stringify({ site: 'acme' }))}`),
    router: coreRouter,
    createContext: () => ({ runtime, grant: { principal: 'operator:cli', installation: true, memberships: [] } }),
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  const { data } = JSON.parse(body).error;
  assert.equal(data.coreError.code, 'STORE_UNAVAILABLE');
  assert.equal(data.stack, undefined);
  assert.doesNotMatch(body, new RegExp(BUCKET));
});

test('over HTTP a hostile unknown key and value are not echoed: fixed messages, schema paths', async () => {
  const hostile = { site: 'acme', '/srv/private/token': 'value-secret', 'sk-live-key': 1 };
  const response = await fetchRequestHandler({
    endpoint: '/rpc',
    req: new Request(`http://local/rpc/sites.status?input=${encodeURIComponent(JSON.stringify(hostile))}`),
    router: coreRouter,
    createContext: () => ({ runtime: fakeRuntime().runtime, grant: null }),
  });
  const body = await response.text();
  assert.equal(response.status, 400);
  assert.doesNotMatch(body, /srv|token|value-secret|sk-live/);
  assert.deepEqual(JSON.parse(body).error.data.coreError.fields, [{ path: '', message: 'holds an unknown key' }]);
});

test('input issues use fixed messages', async () => {
  const caller = createOperatorCaller(fakeRuntime().runtime);
  assert.deepEqual((await coreErrorOf(caller.sites.status({}))).coreError.fields, [{ path: 'site', message: 'has the wrong type' }]);
  assert.deepEqual((await coreErrorOf(caller.sites.status({ site: '' }))).coreError.fields, [{ path: 'site', message: 'is too short' }]);
});
