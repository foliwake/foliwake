// What the drupal plugin declares to the engine (contract §3): its identity, the settings form, the two
// optional HTTP Basic credential references, its capabilities (observed-current, media, element origins)
// and its help text (what is and is not supported).
import type { CredentialField, PluginDescriptor, PluginHelp } from 'foliwake/plugin-api';

import { configSchema } from './settings.js';
import { CREDENTIALS, NORMALIZATION_VERSION } from './session.js';

export const DRUPAL_ID = 'drupal';

const USERNAME_DESCRIPTION =
  'Optional. A read-only Drupal account (basic_auth module) used for every JSON:API and file request. ' +
  'Leave both credentials unset to read published content anonymously.';

const CREDENTIAL_SCHEMA: CredentialField[] = [
  {
    name: CREDENTIALS.username,
    label: 'Drupal user name (HTTP Basic)',
    required: false,
    description: USERNAME_DESCRIPTION,
  },
  {
    name: CREDENTIALS.password,
    label: 'Drupal password (HTTP Basic)',
    required: false,
    description: 'Optional; required when the user name is set.',
  },
];

const SUMMARY =
  'Reads the published articles of a Drupal site (core JSON:API, read-only) in the configured languages and ' +
  'converts them to pages, with their images. One article list page per language is generated; it is ' +
  'published only when selected explicitly, together with the articles it links to.';

const SUPPORTED = [
  'Published article nodes (the default revision), in each configured language; ' +
    'a missing translation creates no page',
  'Title (the page heading), URL alias (with the language prefix) or /node/<id> when there is none',
  'The article image (field_media_image → image media → file); JPEG, PNG, GIF, WebP and AVIF',
  'Body in the Basic HTML format: paragraphs, Heading 2–4, bold, italic, links, ' +
    'bulleted and numbered lists (nested, start number), quotations, line breaks',
  'Images in the body: embedded image media (<drupal-media>) and uploaded images (<img data-entity-type="file">)',
  'Links to other published articles (/node/<id>, URL aliases, absolute links to the Drupal site) and to the ' +
    'article list are rewritten to page paths; external http(s), mailto and tel links are kept',
  'A generated article list page per language (title, image, summary and link, newest first)',
];

const UNSUPPORTED = [
  'Other content types (page, recipe), Drupal menus, views other than the article list, comments, forms and search',
  'Drafts and moderation states (only the published default revision is read)',
  'Tables, iframes and embeds, Heading 1/5/6, horizontal lines, code, underline/strikethrough, inline styles, ' +
    'classes, captions and other elements or attributes: the page is not accepted and the error names the ' +
    'element (nothing is dropped silently)',
  'Links to Drupal content outside the published articles of this source, relative links and links with a ' +
    'query string (error)',
  'Remote images and SVG (error)',
  'Tags: not published yet (the page format has no tag field)',
  'Link targets, rel, hreflang, image alignment, width/height and view modes are not published (warning)',
];

const HELP: PluginHelp = {
  summary: SUMMARY,
  links: [
    {
      label: 'Drupal JSON:API module',
      url: 'https://www.drupal.org/docs/core-modules-and-themes/core-modules/jsonapi-module',
    },
    {
      label: 'Drupal HTTP Basic Authentication module',
      url: 'https://www.drupal.org/docs/core-modules-and-themes/core-modules/http-basic-authentication-module',
    },
  ],
  supported: SUPPORTED,
  unsupported: UNSUPPORTED,
};

export const descriptor: PluginDescriptor = {
  id: DRUPAL_ID,
  displayName: 'Drupal (articles)',
  packageVersion: '0.1.0', // the registry records the installed package.json version
  apiVersion: 1,
  normalizationVersion: NORMALIZATION_VERSION,
  configSchema,
  credentialSchema: CREDENTIAL_SCHEMA,
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['element'], preservesLayout: false },
  help: HELP,
};
