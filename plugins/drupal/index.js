// `drupal` — Foliwake content-source plugin (API v1).
// Reads published Drupal `article` nodes read-only through core JSON:API,
// converts their `basic_html` body to Foliwake Markdown and generates one
// article list page per language. Written only against `foliwake/plugin-api`
// (types, erased at run time); no engine module is imported at run time, and
// every request goes through the engine's approved fetch (`op.fetch`).
//
// Package entry: exports `descriptor` and `createPlugin()`.
import { CREDENTIALS, NORMALIZATION_VERSION, createSession } from './lib/session.js';
import { configSchema, normalizeSettings, validateSettings } from './lib/settings.js';

/** @typedef {import('foliwake/plugin-api').PluginDescriptor} PluginDescriptor */
/** @typedef {import('foliwake/plugin-api').SourcePlugin} SourcePlugin */

export const DRUPAL_ID = 'drupal';
export { NORMALIZATION_VERSION };

/** @type {PluginDescriptor} */
export const descriptor = {
  id: DRUPAL_ID,
  displayName: 'Drupal (articles)',
  packageVersion: '0.1.0', // the registry records the installed package.json version
  apiVersion: 1,
  normalizationVersion: NORMALIZATION_VERSION,
  configSchema,
  credentialSchema: [
    { name: CREDENTIALS.username, label: 'Drupal user name (HTTP Basic)', required: false, description: 'Optional. A read-only Drupal account (basic_auth module) used for every JSON:API and file request. Leave both credentials unset to read published content anonymously.' },
    { name: CREDENTIALS.password, label: 'Drupal password (HTTP Basic)', required: false, description: 'Optional; required when the user name is set.' },
  ],
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['element'], preservesLayout: false },
  help: {
    summary: 'Reads the published articles of a Drupal site (core JSON:API, read-only) in the configured languages and converts them to pages, with their images. One article list page per language is generated; it is published only when selected explicitly, together with the articles it links to.',
    links: [
      { label: 'Drupal JSON:API module', url: 'https://www.drupal.org/docs/core-modules-and-themes/core-modules/jsonapi-module' },
      { label: 'Drupal HTTP Basic Authentication module', url: 'https://www.drupal.org/docs/core-modules-and-themes/core-modules/http-basic-authentication-module' },
    ],
    supported: [
      'Published article nodes (the default revision), in each configured language; a missing translation creates no page',
      'Title (the page heading), URL alias (with the language prefix) or /node/<id> when there is none',
      'The article image (field_media_image → image media → file); JPEG, PNG, GIF, WebP and AVIF',
      'Body in the Basic HTML format: paragraphs, Heading 2–4, bold, italic, links, bulleted and numbered lists (nested, start number), quotations, line breaks',
      'Images in the body: embedded image media (<drupal-media>) and uploaded images (<img data-entity-type="file">)',
      'Links to other published articles (/node/<id>, URL aliases, absolute links to the Drupal site) and to the article list are rewritten to page paths; external http(s), mailto and tel links are kept',
      'A generated article list page per language (title, image, summary and link, newest first)',
    ],
    unsupported: [
      'Other content types (page, recipe), Drupal menus, views other than the article list, comments, forms and search',
      'Drafts and moderation states (only the published default revision is read)',
      'Tables, iframes and embeds, Heading 1/5/6, horizontal lines, code, underline/strikethrough, inline styles, classes, captions and other elements or attributes: the page is not accepted and the error names the element (nothing is dropped silently)',
      'Links to Drupal content outside the published articles of this source, relative links and links with a query string (error)',
      'Remote images and SVG (error)',
      'Tags: not published yet (the page format has no tag field)',
      'Link targets, rel, hreflang, image alignment, width/height and view modes are not published (warning)',
    ],
  },
};

/** @returns {SourcePlugin} */
export function createPlugin() {
  return {
    descriptor,
    validateConfig(settings) {
      return validateSettings(settings);
    },
    async create(settings, ctx) {
      const checked = validateSettings(settings);
      if (!checked.ok) throw Object.assign(new Error(`drupal: invalid settings (${checked.diagnostics.map((d) => d.field).join(', ')})`), { code: 'SOURCE_CONFIG_INVALID' });
      return createSession(normalizeSettings(settings), ctx);
    },
  };
}
