// A string `default` in a plugin's settings schema (src/sources/schema.ts): the value a settings form starts
// with. It must itself be a valid value of its field; the engine never fills it in, so a required field with a
// default is still required.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseObjectSchema, validateSettings } from '../../dist/sources/schema.js';

const schemaWith = (branch) => ({
  type: 'object',
  properties: { branch: { type: 'string', title: 'Branch', ...branch } },
  required: ['branch'],
});

test('a valid string default is kept in the parsed schema', () => {
  const { schema, problems } = parseObjectSchema(schemaWith({ minLength: 1, default: 'main' }));
  assert.deepEqual(problems, []);
  assert.equal(schema.properties.branch.default, 'main');
});

test('a default that is not a valid value of its field is refused', () => {
  for (const branch of [
    { default: 7 },
    { minLength: 5, default: 'main' },
    { enum: ['a', 'b'], default: 'c' },
    { pattern: '^v', default: 'main' },
  ]) {
    const { schema, problems } = parseObjectSchema(schemaWith(branch));
    assert.equal(schema, null, JSON.stringify(branch));
    assert.deepEqual(problems, [
      'configSchema.properties.branch.default must be a string that is a valid value of the field',
    ]);
  }
});

test('a default is not filled in by the engine: the required field stays required', () => {
  const { schema } = parseObjectSchema(schemaWith({ default: 'main' }));
  const result = validateSettings(schema, {}, { configDir: '/' });
  assert.equal(result.ok, false);
  assert.match(result.diagnostics[0].message, /"branch" is required/);
});

test('`default` is only part of the string vocabulary', () => {
  const { problems } = parseObjectSchema({
    type: 'object',
    properties: { on: { type: 'boolean', title: 'On', default: true } },
  });
  assert.deepEqual(problems, ['configSchema.properties.on: unknown key "default"']);
});
