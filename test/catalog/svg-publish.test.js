// Pages that show SVG pictures of the media catalog (docs/contracts/media-catalog.md §8.3): one file with the bytes the
// author made, its size in the HTML, no srcset, and the sandbox policy from every listener; the page image of a page
// and its social preview; and a version whose bytes may not be shown, which no page gets past.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';

import { startSitesOrigin } from '@foliwake/origin/server';

import { SAFE, svgHeaders, svgSign } from '../helpers/svg.js';
import { T, assetSite, codeOf, done, picture, previewed } from './asset-site.js';
import { previewAuth, PREVIEW_TOKEN, request } from './private-site.js';

const SIGN = svgSign();
const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const KEY = `media/${hashOf(SIGN)}.svg`;
const AS_PICTURE = { kind: 'image', ext: 'svg', class: 'private' };
const LIVE_URL = 'https://signs.example.com';

let site;
let sign;
before(async () => {
  site = await assetSite({ pages: { plain: 'No pictures.' }, options: { liveUrl: LIVE_URL } });
  sign = await site.editor.createFile('signs/stop', SIGN, AS_PICTURE);
  await site.editor.editAlt(sign, 'Stop.');
});
after(() => site?.close());

const signsPage = ['![](asset:signs/stop)', ':::hero\n\n## Hero\n\n![Large](asset:signs/stop)\n\n:::'].join('\n\n');

async function listening(channel, config, work) {
  const sites = [{ id: 'test', store: site.store, ...config }];
  const server = await startSitesOrigin({ channel, port: 0, sites, log() {} });
  try {
    return await work(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('a page shows the file itself: one address, its size, no srcset', T, async () => {
  await site.write('signs', signsPage, 'authoring: blocks-v1\nimage: asset:signs/stop\n');
  await previewed(site);
  const { signs } = await site.entries('preview');
  assert.deepEqual(signs.media, [KEY]);
  const { body } = await site.store.get(KEY);
  assert.ok(body.equals(SIGN), 'the bytes as they were uploaded');
  const html = await site.body(signs);
  const [first, second] = html.match(/<img[^>]*>/g);
  assert.match(first, new RegExp(`^<img src="/${KEY}" width="60" height="40" alt="Stop\\."`));
  assert.match(second, new RegExp(`src="/${KEY}" width="60" height="40" alt="Large"`));
  assert.doesNotMatch(html, /srcset|sizes=|<svg/);
  assert.deepEqual([signs.metadata.image, signs.metadata.image_srcset], [`/${KEY}`, []]);
  assert.equal(signs.metadata.assets.versions[`${sign}@1`].ext, 'svg');
});

test('live and preview send it under the sandbox policy, for every method and range', T, async () => {
  done(await site.publisher.publish({ pages: ['signs'], requestedBy: 'test' }));
  const ask = async (port, host, auth) => {
    for (const method of ['GET', 'HEAD']) {
      for (const more of [{}, { range: 'bytes=0-9' }]) {
        const answer = await request(port, `/${KEY}`, { host, method, headers: { ...auth, ...more } });
        assert.ok([200, 206].includes(answer.status), `${method} ${answer.status}`);
        assert.deepEqual(svgHeaders(answer.headers), SAFE, `${host} ${method} ${JSON.stringify(more)}`);
      }
    }
  };
  await listening('live', { liveHosts: ['signs.localhost'] }, (port) => ask(port, 'signs.localhost', {}));
  const preview = { previewBaseHost: 'preview.signs.localhost', authToken: PREVIEW_TOKEN };
  await listening('preview', preview, (port) => ask(port, 'preview.signs.localhost', previewAuth));
});

/** `store`, and the keys every read asked of it. */
function watched(store) {
  const asked = [];
  const reads = ['get', 'getIfNoneMatch', 'head', 'getStream', 'readBounded'];
  const view = new Proxy(store, {
    get(target, name) {
      const member = target[name];
      if (typeof member !== 'function') return member;
      return (...args) => {
        if (reads.includes(name)) asked.push(args[0]);
        return member.apply(target, args);
      };
    },
  });
  return { view, asked };
}

test('its private key is answered 404 and never kept, before anything is read', T, async () => {
  const hash = hashOf(SIGN);
  const { view, asked } = watched(site.store);
  const refusedOn = (host, auth) => async (port) => {
    asked.length = 0; // a listener that starts reads whose storage it is
    for (const at of [`/private/${hash}.svg`, `/private/derived/thumb-v1/${hash}/small.svg`]) {
      for (const options of [{}, { method: 'HEAD' }, { headers: { range: 'bytes=0-9' } }]) {
        const answer = await request(port, at, { host, ...options, headers: { ...auth, ...options.headers } });
        assert.equal(answer.status, 404, at);
        assert.match(answer.headers['cache-control'], /no-store/, at);
        assert.ok(!answer.body.includes('<svg'), at);
      }
    }
    assert.deepEqual(asked, [], 'nothing was read');
  };
  const live = { store: view, liveHosts: ['signs.localhost'] };
  await listening('live', live, refusedOn('signs.localhost', {}));
  const preview = { store: view, previewBaseHost: 'preview.signs.localhost', authToken: PREVIEW_TOKEN };
  await listening('preview', preview, refusedOn('preview.signs.localhost', previewAuth));
  // Control: any other path there is looked for.
  await listening('live', live, async (port) => {
    asked.length = 0;
    await request(port, `/private/${hash}`, { host: 'signs.localhost' });
    assert.notDeepEqual(asked, []);
  });
});

test('the social preview of a page with an SVG as its image names no picture', T, async () => {
  const config = { liveHosts: ['signs.localhost'], liveUrl: LIVE_URL };
  await listening('live', config, async (port) => {
    const { body } = await request(port, '/signs', { host: 'signs.localhost' });
    assert.match(body.toString(), /<meta property="og:title"/);
    assert.doesNotMatch(body.toString(), /og:image/);
  });
});

test('where a CDN resizes pictures an SVG stays the one file of the site', T, async () => {
  const resize = { by: 'cdn', cdnBase: 'https://img.example.net' };
  const other = await assetSite({ pages: {}, options: { imageResize: resize } });
  try {
    await other.editor.createFile('signs/stop', SIGN, AS_PICTURE);
    await other.editor.create('signs/go', await picture(60, 40, { r: 1, g: 200, b: 2 }), 'Go.');
    await other.write('signs', '![Stop](asset:signs/stop)');
    await other.write('both', '![Stop](asset:signs/stop)\n\n![Go](asset:signs/go)');
    await previewed(other);
    const { signs, both } = await other.entries('preview');
    assert.deepEqual(signs.media, [KEY]);
    assert.doesNotMatch(await other.body(signs), /cdn-cgi/);
    assert.equal('image_cdn' in signs.metadata, false, 'the page needs nothing of the CDN');
    assert.equal(both.metadata.image_cdn, resize.cdnBase);
  } finally {
    await other.close();
  }
});

test('an item goes from a picture of pixels to an SVG and back, by its versions', T, async () => {
  const item = await site.editor.create('signs/go', await picture(60, 40, { r: 1, g: 200, b: 1 }), 'Go.');
  await site.write('go', '![](asset:signs/go)');
  const shown = async () => {
    await previewed(site);
    return (await site.entries('preview')).go.media.map((key) => key.split('.')[1]);
  };
  assert.deepEqual(await shown(), ['png']);
  await site.editor.replaceFile(item, svgSign('#0a0'), { ext: 'svg', class: 'private' });
  assert.deepEqual(await shown(), ['svg']);
  await site.editor.replace(item, await picture(50, 40, { r: 1, g: 201, b: 1 }));
  assert.deepEqual(await shown(), ['png']);
});

test('a version whose bytes may not be shown stops its page, whoever let it into the catalog', T, async () => {
  const hostile = svgSign('#000', { inside: '<script>alert(1)</script>' });
  await site.editor.createFile('signs/hostile', hostile, AS_PICTURE);
  await site.write('hostile', '![Hostile](asset:signs/hostile)');
  const result = await site.publisher.preview({ pages: ['hostile'], requestedBy: 'test' });
  assert.equal(result.state, 'failed', codeOf(result));
  assert.match(JSON.stringify(result), /it has a script \(line 4\)/);
  assert.equal((await site.store.get(`media/${hashOf(hostile)}.svg`)).status, 'missing');
  await site.write('hostile', 'Nothing.');
});

test('an SVG that was added as a download is a link, and a picture is told how to become one', T, async () => {
  await site.editor.createFile('files/stop', SIGN, { kind: 'file', ext: 'fwdl', original: 'svg' });
  await site.write('files', '![Stop](asset:files/stop)');
  const result = await site.publisher.preview({ pages: ['files'], requestedBy: 'test' });
  assert.match(JSON.stringify(result), /CONTENT_ASSET_KIND.*Add the SVG to the media catalog again/);
  await site.write('files', '[Stop](asset:files/stop)');
  await previewed(site);
  assert.match(await site.body((await site.entries('preview')).files), /download="stop\.svg"/);
});
