// The declarative settings form of the drupal plugin (descriptor `configSchema`): the site address,
// the languages to publish and the generated article list. The engine checks settings against it;
// settings.ts adds the rules a schema cannot express.
import type { ObjectSchema } from 'foliwake/plugin-api';

import { LANGCODE, PAGE_PATH, PREFIX } from './rules.js';

const BASE_URL_DESCRIPTION =
  'The Drupal site root, e.g. https://cms.example.org (http or https, no user name, password, query or ' +
  'fragment). JSON:API is read below it; images are downloaded only from this same address.';
const LANGUAGES_DESCRIPTION =
  'The languages to publish, the first one being the default. ' +
  'A node without a translation in a language creates no page in it.';
const DRUPAL_PREFIX_DESCRIPTION =
  'The prefix Drupal puts before paths and JSON:API in this language (e.g. "es" for /es/jsonapi); ' +
  'empty when none. Default: the language code.';
const PATH_PREFIX_DESCRIPTION =
  'The prefix of this language\'s pages on the website (e.g. "es" for /es/articles/…); empty for none. ' +
  'Default: empty for the first language, the language code for the others.';
const LIST_TITLE_DESCRIPTION = 'The heading of the generated article list page in this language. Default: "Articles".';
const LIST_DESCRIPTION =
  'One generated page per language listing the published articles, newest first (default true). ' +
  'It is published only when selected explicitly.';
const LIST_PATH_DESCRIPTION = 'The path of the generated list page without a language prefix (default /articles).';

/** One entry of `languages`. */
const LANGUAGE_SCHEMA: ObjectSchema = {
  type: 'object',
  title: 'Language',
  properties: {
    langcode: {
      type: 'string',
      title: 'Drupal language code',
      description: 'e.g. en, es, pt-br',
      minLength: 2,
      maxLength: 24,
      pattern: LANGCODE.source,
    },
    drupalPrefix: {
      type: 'string',
      title: 'Drupal URL prefix',
      description: DRUPAL_PREFIX_DESCRIPTION,
      maxLength: 40,
      pattern: PREFIX.source,
    },
    pathPrefix: {
      type: 'string',
      title: 'Website path prefix',
      description: PATH_PREFIX_DESCRIPTION,
      maxLength: 40,
      pattern: PREFIX.source,
    },
    listTitle: {
      type: 'string',
      title: 'Article list title',
      description: LIST_TITLE_DESCRIPTION,
      minLength: 1,
      maxLength: 200,
    },
  },
  required: ['langcode'],
};

export const configSchema: ObjectSchema = {
  type: 'object',
  title: 'Drupal (JSON:API)',
  properties: {
    baseUrl: {
      type: 'string',
      title: 'Drupal site address',
      description: BASE_URL_DESCRIPTION,
      minLength: 8,
      maxLength: 300,
      kind: 'url',
    },
    languages: {
      type: 'array',
      title: 'Languages',
      description: LANGUAGES_DESCRIPTION,
      maxItems: 10,
      items: LANGUAGE_SCHEMA,
    },
    list: {
      type: 'boolean',
      title: 'Generate the article list page',
      description: LIST_DESCRIPTION,
    },
    listPath: {
      type: 'string',
      title: 'Article list path',
      description: LIST_PATH_DESCRIPTION,
      minLength: 2,
      maxLength: 150,
      pattern: PAGE_PATH.source,
    },
  },
  required: ['baseUrl', 'languages'],
};
