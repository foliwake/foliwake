// The conformance kit (foliwake/conformance) over the drupal connector loaded
// as a package (loadPluginPackage), driven through the real engine
// (configuration, coordinator, snapshots) with the JSON:API emulator as the
// kit's TEST-ONLY Fixtures.fetch seam. HTTP Basic credentials by reference;
// the password must never appear in any output, log or stored record.
import { loadPluginPackage, runConformance } from '../../../dist/sources/conformance.js';
import { FakeDrupal, installed, smallSite } from './helpers.js';

const USER = 'kit-reader';
const PASSWORD = 'kit-reader-password-7f3a';
const AUTH = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;
let current = null;

const plugin = await loadPluginPackage(installed.packageDir);
runConformance({
  plugin,
  fixtures: {
    fetch: (url, init) => current.fetch(url, init),
    invalidSettings: [
      { settings: { baseUrl: 'ftp://drupal.test', languages: [{ langcode: 'en' }] }, why: 'not http(s)' },
      { settings: { baseUrl: 'http://user:pw@drupal.test', languages: [{ langcode: 'en' }] }, why: 'credentials in the URL' },
      { settings: { baseUrl: 'http://drupal.test', languages: [] }, why: 'no language' },
      { settings: { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }, { langcode: 'en' }] }, why: 'duplicate language' },
      { settings: { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }, { langcode: 'es', pathPrefix: 'media' }] }, why: 'reserved prefix' },
      { settings: { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }], listPath: '/Articles' }, why: 'list path not normalized' },
    ],
    async setup() {
      const { drupal, first, second, fileEn } = smallSite(new FakeDrupal({ auth: AUTH }));
      current = drupal;
      return {
        source: { id: 'articles', owns: ['/articles', '/es'], settings: { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] }, credentials: { username: 'KIT_DRUPAL_USER', password: 'KIT_DRUPAL_PASSWORD' } },
        env: { KIT_DRUPAL_USER: USER, KIT_DRUPAL_PASSWORD: PASSWORD },
        secret: PASSWORD,
        rename: async () => drupal.editArticle(second, 'en', { alias: '/articles/carrots-renamed' }),
        breakMedia: async () => {
          // The file entity stays, its bytes are gone: the article's image cannot be read.
          drupal.files.get(fileEn).bytesGone = true;
          return `${first}:en`;
        },
        change: async () => drupal.editArticle(second, 'en', { body: '<p>Changed during the sync.</p>' }),
        makeUnavailable: async () => {
          drupal.down = true;
        },
        makeEmpty: async () => drupal.nodes.clear(),
      };
    },
  },
});
