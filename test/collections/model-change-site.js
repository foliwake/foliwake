// Shared fixtures of the model-change tests (structured-content.md §6.8): an events model with a public `year`, a site
// with `history` published from a reviewed preview, and a migration to other code. Not a test file.
import { done, entitySite, MODEL, preparedCode, previewed, publishReviewed, ROWS } from './entity-site.js';

export const QLD = 'In `events:qld-1859` it began.';

/** The events model with a public `year` shown as the title of a reference. */
export const DATED = {
  ...MODEL,
  fields: [...MODEL.fields, { name: 'year', type: 'int', public: true }],
  display: { label: 'title', title: 'year' },
};
export const DATED_ROWS = ROWS.map((row, i) => ({ ...row, year: 1859 - i }));
export const withField = (name, change) => ({
  ...DATED,
  fields: DATED.fields.map((f) => (f.name === name ? { ...f, ...change } : f)),
});
export const UNDATED = { ...withField('year', { public: false }), display: { label: 'title' } };

/** A site with `pages` published from a reviewed preview; returns it with the live code release. */
export async function publishedSite(code = { model: DATED }, pages = { history: QLD }) {
  const site = await entitySite({ pages, rows: DATED_ROWS, code });
  done(await publishReviewed(site, Object.keys(pages), await previewed(site)));
  const ref = await site.json('refs/live.json');
  const live = (await site.json(`site-releases/${ref.site_release}.json`)).code_release;
  return { site, live };
}

export const warningsOf = (result, code) => (result.blockWarnings ?? []).filter((w) => w.code === code);

/** A migration of every live page to `code`; returns its result. */
export async function migrationTo(site, code, message) {
  const codeRelease = await preparedCode(site, code, message);
  const prepared = await site.publisher.prepareMigration({ codeRelease, requestedBy: 'test' });
  done(prepared);
  return prepared;
}
