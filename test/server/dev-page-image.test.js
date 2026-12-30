// `pageImage: first` while a site is worked on: `foliwake dev` and `foliwake page check` compile pages with the setting
// of the working folder, as a preview does with that of its code. A page with a page image has the tags of a link
// preview.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { workingCode } from '../../dist/core/content/working-code.js';
import { createWorkspace, startServer } from '../integration/helpers.js';

const PAGE = '---\nid: road\npath: /road\ntitle: Road\n---\n\n# Road\n\n![Road](images/road.jpg)\n';
const SETTINGS = { on: 'version: 1\npageImage: first\n', off: 'version: 1\n' };

let workspace;
before(async () => {
  workspace = await createWorkspace();
  await workspace.write('content/road.md', PAGE);
});
after(() => workspace.remove());

for (const [state, text] of Object.entries(SETTINGS)) {
  const outcome = state === 'on' ? 'has a page image' : 'has none';
  test(`dev and check: with the setting ${state} a page with a picture ${outcome}`, async (t) => {
    await workspace.write('site.yaml', text);
    const dev = await startServer(workspace);
    t.after(dev.close);
    const html = await (await fetch(`${dev.origin}/road`)).text();
    assert.match(html, /<img src="\/media\/images\/road\.jpg/);
    assert.equal(html.includes('property="og:title"'), state === 'on');

    const { compile } = await workingCode({ codeRoot: workspace.cwd, data: null }, null);
    const { pages } = await buildSite({ cwd: workspace.cwd, ...compile });
    const page = pages.find(({ id }) => id === 'road');
    assert.equal(page.image?.startsWith('/media/images/road.jpg') ?? false, state === 'on');
  });
}
