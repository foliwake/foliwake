// How the S3 adapter reads multipart answers (s3-multipart.ts) and decides its conditional-completion probe
// (s3-multipart-probe.ts), over a scripted endpoint: a completion result, an error document inside a 200, a 412, a
// 200 that is neither, and a store that ignores If-None-Match on completion.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';

import { createS3Store } from '@foliwake/versioned-repository/store/s3';

const xml = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
const RESULT = xml('<CompleteMultipartUploadResult><ETag>&quot;abc-2&quot;</ETag></CompleteMultipartUploadResult>');
const errorDoc = (code, attributes = '') => xml(`<Error${attributes}><Code>${code}</Code></Error>`);

/** A scripted endpoint: objects by key; `completion(existing)` answers CompleteMultipartUpload. */
function scripted(completion) {
  const objects = new Map();
  const fetch = async (request) => {
    const url = new URL(request.url);
    const key = url.pathname.split('/').slice(2).join('/');
    const body =
      request.method === 'PUT' || request.method === 'POST' ? Buffer.from(await request.arrayBuffer()) : null;
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      return new Response(
        xml('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>'),
      );
    }
    if (request.method === 'PUT' && url.searchParams.has('partNumber'))
      return new Response('', { headers: { etag: '"p1"' } });
    if (request.method === 'POST' && url.searchParams.has('uploadId'))
      return completion(objects.has(key), objects, key);
    if (request.method === 'DELETE') return (objects.delete(key), new Response(null, { status: 204 }));
    if (request.method === 'PUT') {
      if (request.headers.get('if-none-match') === '*' && objects.has(key))
        return new Response(errorDoc('PreconditionFailed'), { status: 412 });
      objects.set(key, body);
      return new Response('', { headers: { etag: '"o1"' } });
    }
    if (request.method === 'GET' && objects.has(key))
      return new Response(objects.get(key), { headers: { etag: '"o1"' } });
    return new Response(errorDoc('NoSuchKey'), { status: 404 });
  };
  return createS3Store({
    endpoint: 'http://s3.invalid',
    bucket: `b${randomBytes(4).toString('hex')}`,
    accessKeyId: 'a',
    secretAccessKey: 's',
    fetch,
  });
}

async function completeOne(store) {
  const bytes = Buffer.from('a part');
  const { uploadId } = await store.createMultipart('media/x.mp3');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const body = new Blob([bytes]).stream();
  const part = await store.putPart('media/x.mp3', uploadId, 1, body, { bytes: bytes.length, sha256 });
  return store.completeMultipartCreateOnly('media/x.mp3', uploadId, [{ partNumber: 1, token: part.token }]);
}

const answered =
  (text, status = 200) =>
  () =>
    new Response(text, { status });

describe('S3 multipart answers', () => {
  test('a completion result is created, with the ETag of its body', async () => {
    assert.deepEqual(await completeOne(scripted(answered(RESULT))), { status: 'created', token: '"abc-2"' });
  });

  test('412, and PreconditionFailed inside a 200, are exists', async () => {
    assert.deepEqual(await completeOne(scripted(answered(errorDoc('PreconditionFailed'), 412))), { status: 'exists' });
    assert.deepEqual(await completeOne(scripted(answered(errorDoc('PreconditionFailed')))), { status: 'exists' });
  });

  test('an error document inside a 200 is never created, attributes or not', async () => {
    const invalid = scripted(answered(errorDoc('InvalidPart', ' xmlns="http://s3.amazonaws.com/doc/2006-03-01/"')));
    await assert.rejects(completeOne(invalid), { kind: 'unavailable' });
    await assert.rejects(completeOne(scripted(answered(errorDoc('InternalError')))), { kind: 'ambiguous' });
  });

  test('a 200 that is neither a result nor an error is ambiguous', async () => {
    await assert.rejects(completeOne(scripted(answered(''))), { kind: 'ambiguous' });
    await assert.rejects(completeOne(scripted(answered(xml('<Something/>')))), { kind: 'ambiguous' });
  });
});

describe('S3 conditional-completion probe', () => {
  test('a store that refuses to complete over an existing key: multipart is create-only', async () => {
    const honours = scripted((existing) =>
      existing ? new Response(errorDoc('PreconditionFailed'), { status: 412 }) : new Response(RESULT),
    );
    assert.equal(await honours.multipartCreateOnly(), true);
  });

  test('a store that ignores the condition: not create-only, so uploads spool', async () => {
    const ignores = scripted((_existing, objects, key) => {
      objects.set(key, Buffer.from('replaced'));
      return new Response(RESULT);
    });
    assert.equal(await ignores.multipartCreateOnly(), false);
  });

  test('a probe that fails decides nothing and answers false', async () => {
    assert.equal(await scripted(answered(errorDoc('InternalError'), 500)).multipartCreateOnly(), false);
  });
});
