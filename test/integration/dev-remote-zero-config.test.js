// `foliwake dev --remote` with a zero-config site (no components/components.json): the descriptor the
// engine generates from the block folders is served where the loader requests it, the page template
// the remote page names is applied as preview and live apply it, and a hand-written descriptor still
// wins, as in a code release. Against a fake remote origin on loopback.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { HTML_CONTRACT } from '@foliwake/release-formats/constants';

import { startRemoteDevServer } from '../../dist/server/remote-dev.js';
import { startFakeRemote } from './remote-helpers.js';
import { BLOCKS, LESSON_BODY, SITE_YAML, createZeroConfigSite } from './zero-config-site.js';

describe('dev --remote with a zero-config site', () => {
  let site;
  let remote;
  let server;
  let origin;
  const logs = [];

  before(async () => {
    site = await createZeroConfigSite();
    remote = await startFakeRemote({ auth: null });
    remote.page('/lessons/one', { title: 'One', body: LESSON_BODY, template: 'lesson' });
    remote.page('/lessons/plain', { title: 'Plain', body: LESSON_BODY });
    remote.page('/lessons/other', { title: 'Other', body: LESSON_BODY, template: 'unknown-one' });
    const target = { channel: 'preview', origin: remote.origin, auth: null, from: 'test' };
    server = await startRemoteDevServer({
      cwd: site.cwd, port: 0, target, authorization: null, log: (text) => logs.push(text), timeoutMs: 3000,
    });
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await server?.stopped;
    await remote?.close();
    await site?.remove();
  });

  const get = (pathname) => fetch(`${origin}${pathname}`, { redirect: 'manual' });

  test('the start check finds no descriptor problem', () => {
    assert.equal(logs.filter((line) => /error\(s\)/.test(line)).length, 0, logs.join('\n'));
  });

  test('the generated descriptor is served where the loader requests it', async () => {
    const res = await get('/components/components.json');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const descriptor = await res.json();
    assert.equal(descriptor.htmlContract, HTML_CONTRACT);
    assert.deepEqual(descriptor.components.goals, { css: true, js: true });
    assert.deepEqual(descriptor.blocks, BLOCKS);
    assert.equal(remote.seen('/components').length, 0);
  });

  test('the block assets the descriptor names resolve locally', async () => {
    for (const file of ['/components/goals/goals.css', '/components/goals/goals.js', '/scripts/components.js']) {
      const res = await get(file);
      assert.equal(res.status, 200, file);
      await res.text();
    }
  });

  test('the page gets the local template: attribute, stylesheet order and script', async () => {
    const res = await get('/lessons/one');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /<html lang="en" data-env="local" data-html-contract="\d+" data-template="lesson">/);
    const shell = html.indexOf('href="/styles/styles.css"');
    const template = html.indexOf('<link rel="stylesheet" href="/templates/lesson/lesson.css" data-template-css>');
    const block = html.indexOf('href="/components/goals/goals.css" data-component-css="goals"');
    assert.ok(shell >= 0 && template > shell && block > template, 'shell, template, then component stylesheets');
    const loader = html.indexOf('<script type="module" src="/scripts/components.js"></script>');
    const script = html.indexOf('<script type="module" src="/templates/lesson/lesson.js"></script>');
    assert.ok(loader >= 0 && script > loader, 'the template script after the loader');
    assert.doesNotMatch(html, /data-foliwake-dev-banner/, 'compatible page: no banner');
    assert.doesNotMatch(html, /\/code\//);
  });

  test('template assets are local files and never fetched from the remote site', async () => {
    const css = await get('/templates/lesson/lesson.css');
    assert.equal(css.status, 200);
    assert.match(await css.text(), /local-template-css/);
    const js = await get('/templates/lesson/lesson.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    await js.text();
    assert.equal(remote.seen('/templates').length, 0);
  });

  test('a page without a template gets none', async () => {
    const html = await (await get('/lessons/plain')).text();
    assert.doesNotMatch(html, /data-template/);
    assert.doesNotMatch(html, /\/templates\//);
  });

  test('a template the local code does not have is reported; the content is still shown', async () => {
    const html = await (await get('/lessons/other')).text();
    assert.match(html, /data-foliwake-dev-banner/);
    assert.match(html, /TEMPLATE_UNKNOWN/);
    assert.match(html, /Goal one/);
    assert.doesNotMatch(html, /data-template=/);
  });

  test('an undeclared template asset is a local 404 and never reaches the remote site', async () => {
    const before = remote.requests.length;
    for (const file of ['/templates/unknown-one/unknown-one.css', '/%74emplates/unknown-one/unknown-one.js']) {
      const res = await get(file);
      assert.equal(res.status, 404, file);
      assert.match(await res.text(), /is not served by foliwake dev --remote/, file);
    }
    assert.equal(remote.requests.length, before);
  });

  test('an encoded template path is still the local file', async () => {
    const before = remote.requests.length;
    const res = await get('/%74emplates/lesson/lesson.css');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /local-template-css/);
    const descriptor = await get('/components/%63omponents.json');
    assert.equal(descriptor.status, 200);
    assert.deepEqual((await descriptor.json()).blocks, BLOCKS);
    assert.equal(remote.requests.length, before);
  });

  test('a page path under templates/ is still fetched from the remote site', async () => {
    remote.page('/templates/guide', { title: 'Guide', body: '<p>Guide page</p>' });
    const res = await get('/templates/guide');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Guide page/);
  });

  test('an undeclared block is named against the block folders', async () => {
    remote.page('/lessons/odd', { body: '<div data-component="carousel"><p>Slide</p></div>' });
    const html = await (await get('/lessons/odd')).text();
    assert.match(html, /CODE_COMPONENT_NOT_DECLARED/);
    assert.match(html, /the descriptor generated from components\//);
  });

  test('a hand-written descriptor still wins and is served as the file', async () => {
    const descriptor = { htmlContract: HTML_CONTRACT, components: { goals: { css: true, js: false } } };
    const text = `${JSON.stringify(descriptor)}\n`;
    await site.write('site.yaml', 'version: 1\n');
    await site.write('components/components.json', text);
    try {
      const res = await get('/components/components.json');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), text);
      const html = await (await get('/lessons/odd')).text();
      assert.match(html, /but components\/components\.json does not declare it/);
      const lesson = await (await get('/lessons/one')).text();
      assert.match(lesson, /data-component-css="goals"/);
      assert.match(lesson, /data-template="lesson"/);
    } finally {
      await site.delete('components/components.json');
      await site.write('site.yaml', SITE_YAML);
    }
  });

  test('another missing file under components/ is still a local 404', async () => {
    const res = await get('/components/none.json');
    assert.equal(res.status, 404);
    await res.text();
  });
});
