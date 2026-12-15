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

// The multipart requests: initiation (or its refusal), parts, completion as scripted, abort; null for others.
function multipartAnswer(request, url, script, objects, key) {
  const { method } = request;
  if (url.searchParams.has('uploads') && script.refuseUploads) {
    return new Response(errorDoc('NotImplemented'), { status: 501 });
  }
  if (method === 'POST' && url.searchParams.has('uploads')) {
    return new Response(xml('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>'));
  }
  if (method === 'PUT' && url.searchParams.has('partNumber')) {
    return script.part?.() ?? new Response('', { headers: { etag: '"p1"' } });
  }
  if (method === 'POST' && url.searchParams.has('uploadId')) return script.completion(objects.has(key), objects, key);
  if (method === 'DELETE' && url.searchParams.has('uploadId')) return new Response(null, { status: 204 });
  return null;
}

// Plain objects: a create-only PUT, a GET, a DELETE.
function objectAnswer(request, objects, key, body) {
  if (request.method === 'DELETE') {
    objects.delete(key);
    return new Response(null, { status: 204 });
  }
  if (request.method === 'PUT' && request.headers.get('if-none-match') === '*' && objects.has(key)) {
    return new Response(errorDoc('PreconditionFailed'), { status: 412 });
  }
  if (request.method === 'PUT') {
    objects.set(key, body);
    return new Response('', { headers: { etag: '"o1"' } });
  }
  if (objects.has(key)) return new Response(objects.get(key), { headers: { etag: '"o1"' } });
  return new Response(errorDoc('NoSuchKey'), { status: 404 });
}

/** A scripted endpoint: objects by key; `completion(existing)` answers CompleteMultipartUpload. */
function scripted(completion, { refuseUploads = false, part } = {}) {
  const objects = new Map();
  const script = { completion, refuseUploads, part };
  const fetch = async (request) => {
    const url = new URL(request.url);
    const key = url.pathname.split('/').slice(2).join('/');
    const hasBody = request.method === 'PUT' || request.method === 'POST';
    const body = hasBody ? Buffer.from(await request.arrayBuffer()) : null;
    return multipartAnswer(request, url, script, objects, key) ?? objectAnswer(request, objects, key, body);
  };
  const bucket = `b${randomBytes(4).toString('hex')}`;
  const options = { endpoint: 'http://s3.invalid', bucket, accessKeyId: 'a', secretAccessKey: 's', fetch };
  return Object.assign(createS3Store(options), { objects });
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

describe('S3 multipart answers that are not what they seem', () => {
  test('a result nested in another document, or cut short, is ambiguous', async () => {
    const nested = xml(`<Wrapper>${RESULT.replace(/^<\?xml[^>]*\?>\n/, '')}</Wrapper>`);
    await assert.rejects(completeOne(scripted(answered(nested))), { kind: 'ambiguous' });
    const truncated = RESULT.replace('</CompleteMultipartUploadResult>', '');
    await assert.rejects(completeOne(scripted(answered(truncated))), { kind: 'ambiguous' });
  });

  test('two results, mismatched elements, or an ETag in a comment are ambiguous', async () => {
    const result = RESULT.replace(/^<\?xml[^>]*\?>\n/, '');
    const twice = xml(`${result}${result}`);
    const mismatched = xml('<CompleteMultipartUploadResult><ETag>"a"</Key></CompleteMultipartUploadResult>');
    const commented = xml('<CompleteMultipartUploadResult><!-- <ETag>"a"</ETag> --></CompleteMultipartUploadResult>');
    for (const text of [twice, mismatched, commented]) {
      await assert.rejects(completeOne(scripted(answered(text))), { kind: 'ambiguous' }, text);
    }
  });

  test('an empty ETag, or an ETag named twice, is ambiguous', async () => {
    const empty = xml('<CompleteMultipartUploadResult><ETag></ETag></CompleteMultipartUploadResult>');
    const twice = xml('<CompleteMultipartUploadResult><ETag/><ETag>"a"</ETag></CompleteMultipartUploadResult>');
    const nested = xml(
      '<CompleteMultipartUploadResult><ETag><N/></ETag><ETag>"a"</ETag></CompleteMultipartUploadResult>',
    );
    const markup = xml('<CompleteMultipartUploadResult><ETag><N/></ETag></CompleteMultipartUploadResult>');
    for (const text of [empty, twice, nested, markup]) {
      await assert.rejects(completeOne(scripted(answered(text))), { kind: 'ambiguous' }, text);
    }
  });

  test('a 404 NoSuchUpload error document is an upload gone, at a part or at completion', async () => {
    const gone = answered(errorDoc('NoSuchUpload'), 404);
    await assert.rejects(completeOne(scripted(gone)), { name: 'MultipartUploadGone' });
    await assert.rejects(completeOne(scripted(answered(RESULT), { part: gone })), { name: 'MultipartUploadGone' });
  });

  test('NoSuchUpload quoted inside another answer, or with another status, is no upload gone', async () => {
    const quoted = xml('<Gateway><Upstream><Code>NoSuchUpload</Code></Upstream></Gateway>');
    const answers = [answered(quoted, 503), answered(quoted, 404), answered(errorDoc('NoSuchUpload'), 503)];
    for (const answer of answers) {
      const atCompletion = await completeOne(scripted(answer)).catch((error) => error);
      assert.notEqual(atCompletion.name, 'MultipartUploadGone');
      const atPart = await completeOne(scripted(answered(RESULT), { part: answer })).catch((error) => error);
      assert.notEqual(atPart.name, 'MultipartUploadGone');
      assert.equal(atPart.name, 'StoreError');
    }
  });

  test('PreconditionFailed quoted inside another answer is no exists', async () => {
    const quoted = xml('<Gateway><Upstream><Code>PreconditionFailed</Code></Upstream></Gateway>');
    await assert.rejects(completeOne(scripted(answered(quoted, 503))), { kind: 'ambiguous' });
    await assert.rejects(completeOne(scripted(answered(quoted))), { kind: 'ambiguous' });
  });

  test('an error status keeps its meaning: 403 nothing applied, 501 unsupported', async () => {
    await assert.rejects(completeOne(scripted(answered(errorDoc('AccessDenied'), 403))), { kind: 'unavailable' });
    await assert.rejects(completeOne(scripted(answered(errorDoc('NotImplemented'), 501))), { kind: 'unsupported' });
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

  test('a store that refuses multipart uploads: false, and the probe object is removed again', async () => {
    const refusing = scripted(answered(RESULT), { refuseUploads: true });
    assert.equal(await refusing.multipartCreateOnly(), false);
    assert.deepEqual([...refusing.objects.keys()], []);
  });

  test('a probe that fails decides nothing and answers false', async () => {
    assert.equal(await scripted(answered(errorDoc('InternalError'), 500)).multipartCreateOnly(), false);
  });
});
