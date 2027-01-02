// What an author and a developer do with the site, by the ordinary commands of Foliwake in the container.
import assert from 'node:assert/strict';

import { COMMIT } from './container.mjs';

const PAGE_FILE = '/data/site/content/camera-quiz.md';
const SITE_FILE = '/data/site/site.yaml';

const DONE = ['done', 'committed', 'succeeded'];

/** What a command that worked answers with. Some of them answer with an operation that has the result. */
function succeeded(answer) {
  assert.ok(DONE.includes(answer.state), JSON.stringify(answer));
  return answer.result ?? answer;
}

const readPage = ({ shell }) => shell(`cat ${PAGE_FILE}`);
const writePage = ({ shell }, text) => shell(`cat > ${PAGE_FILE}`, text);

/** Changes the page with `edit`; gives back what puts the earlier text back. */
export function editPage(container, edit) {
  const before = readPage(container);
  const after = edit(before);
  assert.notEqual(after, before, 'the edit changes the page');
  writePage(container, after);
  return () => writePage(container, before);
}

/** Release 1 from the committed code, then both pages. */
export function publishFirst(container) {
  succeeded(container.foliwake('code', 'prepare'));
  publish(container, ['home', 'camera-quiz']);
}

/** The preview of the pages as they are now; its release. */
export const preview = ({ foliwake }) => succeeded(foliwake('preview')).siteRelease;

/** Publishes the pages as `reviewed` showed them, and nothing else; the live release. */
export const publish = (container, pages, reviewed = preview(container)) =>
  succeeded(container.foliwake('publish', ...pages, '--expect', reviewed)).siteRelease;

export const liveRelease = ({ foliwake }) => foliwake('site', 'status').live.site_release;

export const rollBack = ({ foliwake }, release) =>
  succeeded(foliwake('release', 'rollback', release, '--latest-live', '--yes'));

/** Another right for the site: site.yaml and every mark together, built and released as one. */
export function changeRight(container, from, to) {
  const rename = (one, other) =>
    container.shell(`sed -i 's/${one}/${other}/g' ${SITE_FILE} ${PAGE_FILE} && cd /data/site && ${COMMIT}`);
  rename(from, to);
  const { codeRelease } = succeeded(container.foliwake('code', 'prepare'));
  const { siteRelease } = succeeded(container.foliwake('migration', 'prepare', codeRelease));
  return {
    commit: () => succeeded(container.foliwake('migration', 'commit', '--expect', `${siteRelease}@${codeRelease}`)),
    /** The files as they were; what is live does not change. */
    undo: () => rename(to, from),
  };
}
