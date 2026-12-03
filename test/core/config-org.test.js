import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { parseProjectConfig } from '../../dist/sites/config.js';

const site = (id, extra = {}) => ({ id, code: { root: `./${id}` }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }], storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-${id}` }, stateDir: `./state/${id}`, liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost`, ...extra });
const parse = (sites) => parseProjectConfig({ raw: { version: 1, sites }, file: path.join(os.tmpdir(), 'foliwake.config.json'), env: {} });

test('`org` of the configuration file: optional, in the form of a site ID, absent from the site when not named', async () => {
  const project = await parse([site('a'), site('b', { org: 'acme' })]);
  assert.equal('org' in project.sites.get('a'), false);
  assert.equal(project.sites.get('b').org, 'acme');
  await assert.rejects(parse([site('a', { org: 'Not Valid' })]), /"org" must match/);
});
