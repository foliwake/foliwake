// The HTML of a data link (src/content/data-link-html.ts) and the zero change of a site without the `data` setting.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TROOPS, TROOPS_LINK, buildPage, dataLinkTag, errors, pageText, warnings } from './data-helpers.js';

const files = (body) => ({ 'p.md': pageText(body), 'data/troops.geojson': TROOPS });

test('exact HTML of a body data link, with its title', async () => {
  const p = await buildPage(files('See [the army](./data/troops.geojson "Minard") here.'));
  const link = dataLinkTag({ href: '/media/data/troops.geojson', title: 'Minard', name: 'troops.geojson' });
  assert.equal(p.body, `<h1>P</h1>\n<p>See ${link}the army</a> here.</p>`);
});

test('a reference-style data link is resolved like an inline one', async () => {
  const p = await buildPage(files('See [the army][t].\n\n[t]: ./data/troops.geojson'));
  assert.ok(p.body.includes(`${TROOPS_LINK}the army</a>`), p.body);
});

test('without the data setting the same page renders exactly as before: an ordinary relative link', async () => {
  const p = await buildPage(files('See [the army](./data/troops.geojson "Minard") here.'), { data: null });
  assert.equal(p.body, '<h1>P</h1>\n<p>See <a href="./data/troops.geojson" title="Minard">the army</a> here.</p>');
  assert.equal('data' in p, false);
  assert.deepEqual(errors(p), []);
  const codes = warnings(p).map(({ code }) => code);
  assert.deepEqual(codes, ['CONTENT_DATA_NOT_ALLOWED'], 'the author is told that the file is not published');
});
