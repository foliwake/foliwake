// The site's own hosts a source plugin receives (ReadPageRequest `siteHosts`): live hosts and aliases, the
// preview base host and the hosts of the public addresses, lower case, without a port, each once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { siteHostsOf } from '../../dist/sites/site-hosts.js';

test('live hosts, the preview base, the public addresses; lower case, no port, no repeats', () => {
  const site = {
    liveHosts: ['Lessons.Gadget.example', 'gadget.localhost'],
    previewBaseHost: 'preview.gadget.localhost',
    liveUrl: 'https://lessons.gadget.example',
    previewUrl: 'http://preview.gadget.localhost:8080/x',
  };
  assert.deepEqual(siteHostsOf(site), ['lessons.gadget.example', 'gadget.localhost', 'preview.gadget.localhost']);
});

test('no public addresses, an unreadable one: the hosts alone', () => {
  assert.deepEqual(siteHostsOf({ liveHosts: ['a.test'], previewBaseHost: 'p.test', liveUrl: null, previewUrl: 'not a url' }), ['a.test', 'p.test']);
});
