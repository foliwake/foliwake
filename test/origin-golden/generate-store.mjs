// Writes the fixed store the origin golden test reads: a published site with pages, a plain URL, indexes,
// media, access rules and a preview. The code it prepares asks for no sitemap; the one in the stored site is of an
// older engine, and is lost when the store is written anew. Run only to change the scenario, then regenerate the golden
// responses: `node test/origin-golden/generate-store.mjs`.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMemoryStore } from '../../dist/store/memory.js';
import { commitCode, git, makeWorkspace, open, writeContent, cleanupAll } from '../publish/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const page = (id, route, extra = '') => `---\nid: ${id}\npath: ${route}\ntitle: Title ${id}\ndescription: About ${id}\nlang: ru\n---\n\n# Title ${id}\n\nBody of ${id}\n${extra}`;
const ACCESS = 'version: 1\nallow: ["/", "/open", "/open-list.json", "/mixed-list.json", "/index"]\ndeny: ["/lessons/**"]\n';
const QUERY = `version: 1
indices:
  open:
    include: ["/open"]
    target: /open-list.json
    properties: [title, description]
  mixed:
    include: ["/**"]
    target: /mixed-list.json
    properties: [title]
`;

const ws = await makeWorkspace();
await writeFile(path.join(ws, 'access.yaml'), ACCESS);
await writeFile(path.join(ws, 'query.yaml'), QUERY);
git(ws, 'add', 'access.yaml', 'query.yaml');
commitCode(ws, 'rules');
const store = createMemoryStore();
const publisher = await open(ws, store, { liveUrl: 'https://example.org' });
await publisher.init({});
await writeContent(ws, 'open.md', page('open', '/open'));
await writeContent(ws, 'lesson.md', page('lesson', '/lessons/a'));
await writeContent(ws, 'index-page.md', page('index-page', '/index'));
const published = await publisher.publish({ pages: ['home', 'open', 'lesson', 'index-page'] });
if (published.state === 'failed') throw new Error(JSON.stringify(published).slice(0, 400));
await writeContent(ws, 'open.md', page('open', '/open', '\nDraft text\n'));
await publisher.preview({});
await publisher.close();

const keys = [...new Set(store.log.filter(([op]) => op !== 'get' && op !== 'head').map(([, key]) => key))].sort();
const objects = {};
for (const key of keys) {
  const object = await store.get(key);
  if (object.status === 'ok') objects[key] = { contentType: object.contentType, base64: object.body.toString('base64') };
}
await writeFile(path.join(here, 'store.json'), `${JSON.stringify(objects, null, 0)}\n`);
await cleanupAll();
console.log(`${Object.keys(objects).length} objects`);
