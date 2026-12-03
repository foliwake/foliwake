// Site setting media.resize: "cdn" (@foliwake/release-formats/media-urls). The
// preview listener serves exactly the generated srcset candidates of the
// entry's own CDN origin and media keys as /media/ paths; every other byte
// stays as stored.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cdnImageUrl, cdnOrigin, previewMediaUrls } from '@foliwake/release-formats/media-urls';
import { variantKeyOf } from '../../dist/media/encode.js';

const CDN = 'https://media.example.net';
const A = `/media/${'a'.repeat(64)}.png`;
const B = `/media/${'b'.repeat(64)}.png`;
const KEYS = ['preview' + A, B.slice(1)]; // a preview key and a live key (a copy of live)
const cdn = (base, w, file) => cdnImageUrl(base, w, file);
const srcset = (base, file) => [480, 960].map((w) => `${cdn(base, w, file)} ${w}w`).join(', ');

test('generated srcset candidates of the entry origin and media keys become own paths', () => {
  const html = `<figure><img src="${A}" srcset="${srcset(CDN, A)}" sizes="100vw" width="960" height="1" alt=""></figure><p><img src="${B}" srcset="${srcset(CDN, B)}" alt="b"></p>`;
  const out = previewMediaUrls(Buffer.from(html), CDN, KEYS).toString();
  assert.equal(out, `<figure><img src="${A}" srcset="${A} 480w, ${A} 960w" sizes="100vw" width="960" height="1" alt=""></figure><p><img src="${B}" srcset="${B} 480w, ${B} 960w" alt="b"></p>`);
});

test('counterexamples stay byte for byte: text, links, alt text, other hosts, unlisted keys, other attributes, other options', () => {
  const url = cdn(CDN, 480, A);
  const bodies = [
    `<p>See ${url} 480w, and "${url}".</p>`,
    `<p><a href="${url}">${url}</a></p>`,
    `<img src="${A}" alt="${url} 480w" srcset="${A} 480w">`,
    `<img src="${A}" srcset="${srcset('https://images.other.example', A)}">`,
    `<img src="${A}" srcset="${srcset('https://media.example.net.evil.example', A)}">`,
    `<img src="${A}" srcset="${srcset(CDN, `/media/${'c'.repeat(64)}.png`)}">`,
    `<img src="${A}" data-srcset="${srcset(CDN, A)}">`,
    `<source srcset="${srcset(CDN, A)}">`,
    `<img src="${A}" srcset="${CDN}/cdn-cgi/image/width=480,format=auto${A} 480w">`,
    `<img src="${A}" srcset="${url}?x=1 480w">`,
    `<pre><code>&#x3C;img srcset="${url} 480w"></code></pre>`,
  ];
  for (const html of bodies) assert.equal(previewMediaUrls(Buffer.from(html), CDN, KEYS).toString(), html, html);
  const plain = Buffer.from(`<p>${url}</p>`);
  assert.equal(previewMediaUrls(plain, CDN, KEYS), plain, 'a body without img srcset is the same Buffer');
});

test('cdnBase: one parser; https host names only', () => {
  assert.deepEqual(cdnOrigin('https://Media.Example.net/'), { ok: true, origin: 'https://media.example.net' });
  for (const bad of ['http://media.example.com', 'https://[::1]', 'https://[2001:db8::1]/', 'https://127.0.0.1', 'https://media.example.com:8443', 'https://media.example.com/images', 'https://media.example.com?', 'https://media.example.com/#x', 'https://u:p@media.example.com', ' https://media.example.com', 'media.example.com', 'https://*.example.com', 'https://media_x.example.com', 'https://media.example.com.', 42]) {
    assert.equal(cdnOrigin(bad).ok, false, String(bad));
  }
});

test('cdn mode keeps its single encode under keys of its own; engine keys are the recorded ones', () => {
  const source = { digest: 'b'.repeat(64), format: 'png' };
  assert.equal(variantKeyOf(source, 1200), variantKeyOf(source, 1200, { mode: 'engine' }));
  assert.notEqual(variantKeyOf(source, 1200, { mode: 'cdn' }), variantKeyOf(source, 1200));
});
