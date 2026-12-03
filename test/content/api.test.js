// Public constants, schemas and path helpers.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../../dist/content/index.js';

test('index.js exports exactly the agreed API', () => {
  assert.deepEqual(Object.keys(api).sort(), [
    'COMPONENT_SCHEMAS',
    'HTML_CONTRACT',
    'RESERVED_PREFIXES',
    'buildSite',
    'formatDiagnostic',
    'localMediaUrl',
    'normalizePathSuggestion',
    'resolveMediaFile',
  ]);
  assert.equal(api.HTML_CONTRACT, 2);
});

test('RESERVED_PREFIXES is the final frozen list', () => {
  const prefixes = [
    '/media', '/components', '/scripts', '/styles', '/_dev', '/code', '/_preview', '/references', '/editor',
  ];
  assert.deepEqual([...api.RESERVED_PREFIXES], prefixes);
  assert.ok(Object.isFrozen(api.RESERVED_PREFIXES));
});

test('COMPONENT_SCHEMAS is deeply frozen and names hero, accordion and lesson', () => {
  const schemas = api.COMPONENT_SCHEMAS;
  assert.deepEqual(Object.keys(schemas).sort(), ['accordion', 'hero', 'lesson']);
  assert.ok(Object.isFrozen(schemas));
  assert.ok(Object.isFrozen(schemas.hero.fields.image.fields.src));
  assert.deepEqual(Object.keys(schemas.hero.fields), ['title', 'description', 'image']);
  assert.deepEqual(Object.keys(schemas.accordion.fields), ['title', 'items']);
  assert.deepEqual(Object.keys(schemas.accordion.fields.items.item.fields), ['title', 'answer']);
  // The lesson component (content-components.md §4.5).
  const step = schemas.lesson.fields.steps.item.fields;
  assert.deepEqual(Object.keys(schemas.lesson.fields), ['lessonId', 'steps']);
  assert.deepEqual(Object.keys(step), ['id', 'title', 'body', 'image', 'question']);
  assert.deepEqual(Object.keys(step.question.fields), ['id', 'prompt', 'setup', 'options', 'correct', 'feedback']);
  assert.deepEqual(Object.keys(step.question.fields.options.item.fields), ['id', 'text', 'feedback']);
  assert.equal(step.question.fields.options.minItems, 2);
  assert.ok(Object.isFrozen(step.question.fields.options.item.fields.id));
  for (const name of Object.keys(schemas)) assert.match(name, /^[a-z][a-z0-9-]*$/);
  assert.throws(() => {
    'use strict';
    schemas.hero.fields.title.required = false;
  }, TypeError);
});

test('normalizePathSuggestion follows the §2.3 algorithm', () => {
  const cases = {
    '/Questions/': '/questions',
    '/questions?x=1#top': '/questions',
    '//a//b/': '/a/b',
    '/about.md': '/about',
    '/about.html': '/about',
    '/Hello World/Ünïcode_x': '/hello-world/n-code_x',
    '/Plant__Watering/_a_-b_': '/plant_watering/a-b',
    '/': '/',
    '': '/',
    'questions': '/questions',
    '/a/./b/../c': '/a/b/c',
    '/media/logo': '/media/logo',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(api.normalizePathSuggestion(input), expected, input);
});
