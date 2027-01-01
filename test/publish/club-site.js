// The photography club's site for publisher and delivery tests: a quiz page with an open note, an invitation that members
// do not need, and a closed explanation. Every closed phrase is in SECRETS.
import '../isolate-ledger.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { blobKey } from '../../dist/publish/records.js';
import { CLUB, readySite, releasedCode, siteYaml } from './closed-pages.js';
import { git, live, readJson } from './helpers.js';
import { done } from './settings-listener.js';

export const TEXT = 'SecretOne: more light at the same speed.';
export const NEXT = 'SecretTwo: less depth of field.';
export const TITLE = 'SecretTitle';
export const SECRETS = ['SecretOne', 'SecretTwo', TITLE, 'secret-anchor'];
const BLOCKS = {
  note: { fields: [{ name: 'text', type: 'text', max: null }] },
  invite: { fields: [{ name: 'text', type: 'text' }] },
  explanation: {
    details: 'title',
    fields: [
      { name: 'title', type: 'heading', level: 3 },
      { name: 'text', type: 'text', max: null },
    ],
  },
};
const INDEX = `version: 1
indices:
  quizzes:
    include: ["/**"]
    target: /quizzes.json
    properties: [title, description]
`;

const block = (opener, ...content) => [opener, ...content, ':::'].join('\n\n');
const closedBlock = (right, text) => block(`:::explanation {access=${right}}`, `### ${TITLE} {#secret-anchor}`, text);

/** The quiz page; `right` null: nothing of it is closed. */
export function quizPage({ right = CLUB, text = TEXT, open = 'Which setting?' } = {}) {
  const marked = [block(`:::invite {access=!${right}}`, 'Members see why.'), closedBlock(right, text)];
  const blocks = [block(':::note', open), ...(right === null ? [] : marked)].join('\n\n');
  const front = 'id: quiz\npath: /quiz\ntitle: Camera quiz\ndescription: Two settings.\nauthoring: blocks-v3\n';
  return `---\n${front}---\n\n# Camera quiz\n\n${blocks}\n`;
}

export const write = ({ ws }, page) => writeFile(path.join(ws, 'content', 'quiz.md'), quizPage(page));

/** A site with the club's blocks, whose generated descriptor declares them; live code has `yaml`. */
export async function clubSite(t, yaml = siteYaml(CLUB, 'sitemap: true\n')) {
  const hooks = {};
  const site = await readySite(t, { hooks, liveUrl: 'https://club.example.com' });
  for (const [name, definition] of Object.entries(BLOCKS)) {
    await mkdir(path.join(site.ws, 'components', name), { recursive: true });
    await writeFile(path.join(site.ws, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  const file = path.join(site.ws, 'components', 'components.json');
  const descriptor = JSON.parse(await readFile(file, 'utf8'));
  for (const name of Object.keys(BLOCKS)) descriptor.components[name] = { css: false, js: false };
  await writeFile(file, JSON.stringify(descriptor));
  await writeFile(path.join(site.ws, 'query.yaml'), INDEX);
  git(site.ws, 'add', 'query.yaml');
  const codeRelease = await releasedCode(site, yaml);
  done(await site.publisher.publish({ pages: ['home'] }));
  return { ...site, hooks, codeRelease };
}

export const preview = async ({ publisher }, request = { pages: ['quiz'] }) =>
  done(await publisher.preview(request)).siteRelease;
export const reviewed = async (site, id) =>
  done(await site.publisher.publish({ pages: ['quiz'], expect: { preview: id } })).siteRelease;
export const entryOf = async ({ store }) => (await live(store)).cr.entries['/quiz'];

export async function previewEntry({ store }) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  return (await readJson(store, `preview/content-releases/${sr.content_release}.json`)).entries['/quiz'];
}

export const html = async ({ store }, digest, prefix = '') =>
  (await store.get(`${prefix}${blobKey(digest)}`)).body.toString('utf8');
