// What the tests of live lookups do again and again: a preview, its publication, the history. Not a test file.
import { done } from './lookup-site.js';

export const by = { requestedBy: 'test' };

/** A full preview of the given rows; its release ID. */
export async function previewed(site, rows = null) {
  if (rows !== null) await site.writeRecipes(rows);
  const result = await site.publisher.preview(by);
  done(result);
  return result.siteRelease;
}

export const publish = (site, preview, more = {}) =>
  site.publisher.publish({ ...by, pages: [], collections: ['recipes'], expect: { preview }, ...more });

/** Publishes the lookup of the rows; its entry on live. */
export async function published(site, rows = null) {
  done(await publish(site, await previewed(site, rows)));
  return site.entry('live');
}

export const historyOf = async (site) => {
  const { history } = await site.entry('live');
  return site.json(`lookups/history/sha256/${history.slice('sha256:'.length)}`);
};

/** Withdraws versions of `recipes` from live as it is now. */
export async function withdraw(site, versions, more = {}) {
  const { site_release: expectLive } = await site.json('refs/live.json');
  return site.publisher.withdraw({ ...by, collection: 'recipes', versions, expectLive, ...more });
}

/** Prepares the code after some of its files changed: texts by name, or values that become JSON. */
export async function preparedCode(site, files) {
  for (const [file, content] of Object.entries(files)) {
    await site.workspace.write(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  await site.workspace.commit('new code');
  const prepared = await site.publisher.prepareCode(by);
  done(prepared);
  return prepared.codeRelease;
}

export const promote = (site, codeRelease) => site.publisher.promoteCode({ ...by, codeRelease });
