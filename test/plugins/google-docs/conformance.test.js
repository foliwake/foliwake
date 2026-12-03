// The shared conformance kit (foliwake/conformance) for the google-docs plugin.
//
// The fixtures keep their upstream (a fake Google: token endpoint, Drive, Docs,
// image host) in memory and answer through the test-only seam `Fixtures.fetch`,
// which the kit uses in place of `op.fetch`. It is never reachable from
// settings or production configuration. Case 8 (`breakMedia`) deletes an image:
// the Docs connector reports it from readPage, tied to the page (owner rule).
// The rate-limit paths through the real engine fetch and ledger are in
// ledger.test.js (the kit's fetch seam bypasses the ledger by design).
import { loadPluginPackage, runConformance } from 'foliwake/conformance';

import { pluginDir } from './installed.js';
import { DOC_FAQ, DOC_GUIDE, DOC_MIME, FOLDER, URL_HERO, doc, guideState, makeGoogle, makeServiceAccount, para } from './helpers.js';


/** The fake Google of the current fixture upstream (each setup() creates a fresh one). */
let current = null;

/** @type {import('foliwake/types/conformance').Fixtures} */
export const fixtures = {
  // TEST-ONLY seam: every request of the plugin goes to the current fake upstream.
  fetch: (url, init) => {
    if (!current) throw new Error('conformance fixture: setup() has not run');
    return current.fetch(url, init);
  },
  paginated: true,
  invalidSettings: [
    { settings: { auth: 'service-account', pages: [] }, why: 'no page mapping' },
    { settings: { auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/Bad Path' }] }, why: 'path is not normalized' },
    { settings: { auth: 'service-account', folderId: FOLDER, pages: [{ documentId: DOC_GUIDE, path: '/a' }], token: 'x' }, why: 'unknown key' },
  ],
  async setup() {
    const sa = makeServiceAccount();
    const state = guideState({ listPageSize: 1 });
    state.files[DOC_FAQ] = { name: 'FAQ', mimeType: DOC_MIME, version: '5', parents: [FOLDER] };
    state.docs[DOC_FAQ] = doc(DOC_FAQ, 'FAQ', [para(['FAQ\n'], 'TITLE'), para(['Answers.\n'])]);
    current = makeGoogle(state, sa);
    return {
      source: {
        id: 'guides',
        owns: ['/guides'],
        settings: { auth: 'service-account', folderId: FOLDER, pages: [{ documentId: DOC_GUIDE, path: '/guides/getting-started' }, { documentId: DOC_FAQ, path: '/guides/faq' }] },
        credentials: { serviceAccountKey: 'FOLIWAKE_TEST_GOOGLE_SA_KEY' },
      },
      env: { FOLIWAKE_TEST_GOOGLE_SA_KEY: sa.json },
      secret: sa.key.private_key,
      // A Drive rename changes the document name, never its ID (identity is stable).
      rename: async () => {
        state.files[DOC_FAQ] = { ...state.files[DOC_FAQ], name: 'Frequently asked', version: '6' };
      },
      breakMedia: async () => {
        delete state.images[URL_HERO];
      },
      change: async () => {
        state.files[DOC_GUIDE] = { ...state.files[DOC_GUIDE], version: String(Number(state.files[DOC_GUIDE].version) + 1) };
      },
      makeUnavailable: async () => {
        state.fail = [() => new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'forbidden' }] } }), { status: 403 })];
      },
      makeEmpty: async () => {
        for (const id of [DOC_GUIDE, DOC_FAQ]) state.files[id] = { ...state.files[id], trashed: true };
      },
    };
  },
};

const plugin = await loadPluginPackage(pluginDir);
runConformance({ plugin, fixtures });
