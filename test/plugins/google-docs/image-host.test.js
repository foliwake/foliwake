// The image host allow-list of fetchImage (an image contentUri is a short-lived capability URL): https only,
// no credentials, no port, a dot-anchored Google user-content host or exactly docs.google.com. A refused URL is
// explained by its scheme, port, or host and first path segment, never by the rest of its path or its query.
// docs.google.com must answer with an image; its only accepted redirect is one to the user-content domain.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PNG, makeGoogle, makeOp, makeServiceAccount } from './helpers.js';
import { media } from './installed.js';

const { fetchImage, imageUriProblem, isGoogleImageUri } = media;

const ACCEPTED = [
  'https://lh7-rt.googleusercontent.com/docsz/AD_4nX-image?key=fixture-key',
  'https://lh3.googleusercontent.com/docsz/case-image',
  'https://LH7-RT.GoogleUserContent.com/docsz/upper-case-host',
  'https://docs.google.com/docs-images-rt/AD_4nX-image?key=fixture-key',
  'https://DOCS.GOOGLE.COM/docs-images-rt/upper-case-host',
];

test('Google user-content and docs.google.com image URLs are accepted', () => {
  for (const uri of ACCEPTED) {
    assert.equal(imageUriProblem(uri), null, uri);
    assert.equal(isGoogleImageUri(uri), true, uri);
  }
});

const REFUSED = [
  ['http://lh3.googleusercontent.com/x', /uses http: \(only https is fetched\)/],
  ['https://user:pw@lh3.googleusercontent.com/x', /carries credentials/],
  ['https://user@lh3.googleusercontent.com/x', /carries credentials/],
  ['https://lh3.googleusercontent.com:8443/x', /names port 8443/],
  ['https://googleusercontent.com.evil.example/x', /on host googleusercontent\.com\.evil\.example$/],
  ['https://evilgoogleusercontent.com/x', /on host evilgoogleusercontent\.com$/],
  ['https://googleusercontent.com/x', /on host googleusercontent\.com$/],
  ['https://docs.google.com.evil.example/docs-images-rt/x', /on host docs\.google\.com\.evil\.example, path \/docs-images-rt\/$/],
  ['https://evil.docs.google.com/x', /on host evil\.docs\.google\.com$/],
  ['https://google.com/x', /on host google\.com$/],
  ['https://drive.google.com/x', /on host drive\.google\.com$/],
  ['http://docs.google.com/docs-images-rt/x', /uses http: \(only https is fetched\)/],
  ['https://docs.google.com:8443/docs-images-rt/x', /names port 8443/],
  ['https://user@docs.google.com/docs-images-rt/x', /carries credentials/],
  ['https://127.0.0.1/x', /on host 127\.0\.0\.1$/],
  ['ftp://lh3.googleusercontent.com/x', /uses ftp:/],
  ['not a url', /not a URL/],
];

test('other locations are refused with a reason', () => {
  for (const [uri, reason] of REFUSED) {
    const problem = imageUriProblem(uri);
    assert.ok(problem !== null, uri);
    assert.match(problem, reason, uri);
    assert.equal(isGoogleImageUri(uri), false, uri);
  }
});

test('a refusal names the host and first path segment, never the rest of the path or the query', () => {
  const problem = imageUriProblem('https://images.example.org/docs-images-rt/CAPABILITY-PATH?key=SECRET-KEY#frag');
  assert.equal(problem, 'it is on host images.example.org, path /docs-images-rt/');
  assert.ok(!/CAPABILITY|SECRET|frag/.test(problem ?? ''));
  // A long or unusual first segment may be a token: it is not shown.
  const token = imageUriProblem(`https://images.example.org/${'A'.repeat(40)}/x`);
  assert.equal(token, 'it is on host images.example.org, path /…');
  assert.equal(imageUriProblem('https://images.example.org/a%2Fb/x'), 'it is on host images.example.org, path /…');
  assert.equal(imageUriProblem('https://images.example.org/v1.2/x'), 'it is on host images.example.org, path /…');
  // A single segment is the file itself (often the capability): not shown.
  assert.equal(imageUriProblem('https://images.example.org/signed-PRIVATE.png?sig=1'), 'it is on host images.example.org');
  assert.equal(imageUriProblem('https://images.example.org/'), 'it is on host images.example.org');
});

test('a long refused hostname is cut', () => {
  const host = `${'a'.repeat(60)}.${'b'.repeat(60)}.example`;
  const problem = imageUriProblem(`https://${host}/x`) ?? '';
  assert.ok(problem.length <= 'it is on host '.length + 100 + ', path /…'.length, problem);
});

// ---- fetchImage against a fake Google (docs.google.com answers, redirects, sign-in pages)

const DOCS_URL = 'https://docs.google.com/docs-images-rt/AD_4nX-docs-image?key=fixture-key';
const CONTENT_URL = 'https://lh7-rt.googleusercontent.com/docsz/AD_4nX-redirected?key=fixture-key-2';

/** fetchImage of `uri` against a fake Google holding `images`; the result or the failure, and the requests. */
async function fetchFrom(uri, images) {
  const google = makeGoogle({ files: {}, docs: {}, images }, makeServiceAccount());
  const { op } = makeOp(google.fetch);
  const outcome = await fetchImage(op, uri).then((value) => ({ value }), (error) => ({ error }));
  return { ...outcome, requests: google.requests };
}

test('docs.google.com: an image answer is accepted, requested without following redirects', async () => {
  const { value, requests } = await fetchFrom(DOCS_URL, { [DOCS_URL]: { bytes: PNG } });
  assert.equal(value?.mediaType, 'image/png');
  assert.deepEqual(requests.map((r) => [r.url, r.redirect]), [[DOCS_URL, 'manual']]);
  // Other hosts keep the engine's same-host redirects.
  const plain = await fetchFrom(CONTENT_URL, { [CONTENT_URL]: { bytes: PNG } });
  assert.deepEqual(plain.requests.map((r) => r.redirect), ['follow']);
});

test('docs.google.com: a sign-in or other HTML page is a clear access failure, not an image error', async () => {
  const html = { bytes: new TextEncoder().encode('<!doctype html><title>Sign in</title>'), headers: { 'content-type': 'text/html; charset=utf-8' } };
  const { error } = await fetchFrom(DOCS_URL, { [DOCS_URL]: html });
  assert.equal(error?.code, 'SOURCE_FORBIDDEN');
  assert.match(error.message, /could not be read as this source's Google account: docs\.google\.com answered with a text\/html page/);
  assert.match(error.fix, /Share the document .* service account/);
  assert.ok(!error.message.includes('AD_4nX') && !error.fix.includes('AD_4nX'), 'no path in the failure');
  // An answer without a content type is not trusted either.
  const untyped = await fetchFrom(DOCS_URL, { [DOCS_URL]: { bytes: PNG, headers: {} } });
  assert.equal(untyped.error?.code, 'SOURCE_FORBIDDEN');
});

test('docs.google.com: a redirect to the user-content domain is followed once, on its own request', async () => {
  const { value, requests } = await fetchFrom(DOCS_URL, {
    [DOCS_URL]: { location: CONTENT_URL },
    // The user-content host may answer with any type: its bytes are checked (sniffImage).
    [CONTENT_URL]: { bytes: PNG, headers: { 'content-type': 'application/octet-stream' } },
  });
  assert.equal(value?.mediaType, 'image/png');
  assert.deepEqual(requests.map((r) => [r.url, r.redirect]), [[DOCS_URL, 'manual'], [CONTENT_URL, 'follow']]);
});

test('docs.google.com: a redirect to a sign-in page or anywhere else is refused, never requested', async () => {
  const signIn = await fetchFrom(DOCS_URL, { [DOCS_URL]: { location: 'https://accounts.google.com/ServiceLogin?continue=SECRET' } });
  assert.equal(signIn.error?.code, 'SOURCE_FORBIDDEN');
  assert.match(signIn.error.message, /answered with a Google sign-in page/);
  assert.equal(signIn.requests.length, 1);
  for (const [location, reason] of [
    ['https://evil.example/docs-images-rt/x?key=SECRET', /redirects to an unexpected location \(it is on host evil\.example, path \/docs-images-rt\/\)/],
    ['https://docs.google.com/other/x', /it is on host docs\.google\.com, path \/other\/\)/],
    ['http://lh7-rt.googleusercontent.com/x', /uses http:/],
    ['https://lh7-rt.googleusercontent.com:444/x', /names port 444/],
  ]) {
    const { error, requests } = await fetchFrom(DOCS_URL, { [DOCS_URL]: { location } });
    assert.equal(error?.code, 'SOURCE_UNSUPPORTED', location);
    assert.match(error.message, reason, location);
    assert.ok(!error.message.includes('SECRET'), location);
    assert.equal(requests.length, 1, `${location} is not requested`);
  }
});
