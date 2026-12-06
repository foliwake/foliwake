// The JSON Schema of block definitions (site-kit/block-1.schema.json) is the
// engine validator's tables (content/pack.ts) and cannot drift from them;
// `$schema` in a definition is ignored by the engine (content/site-code.ts).
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCK_KEYS, FIELD_KEYS, ARGUMENT_KEYS, CORRECT_RULES, ANSWER_ID_RULES } from '../../dist/content/pack.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { BLOCK_SCHEMA_FILE, blockDefinitionSchema, blockSchemaText } from '../../dist/blocks/schema.js';
import { STARTERS_ROOT } from 'create-foliwake/starters';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('the committed schema is the generated one (run `pnpm blocks:schema` after changing content/pack.ts)', async () => {
  assert.equal(await readFile(path.join(ROOT, 'site-kit', BLOCK_SCHEMA_FILE), 'utf8'), blockSchemaText());
});

test('the schema has exactly the keys the engine accepts, closed, with its enums', () => {
  const schema = blockDefinitionSchema();
  assert.deepEqual(Object.keys(schema.properties), ['$schema', ...BLOCK_KEYS]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties.argument.properties), ARGUMENT_KEYS);
  const variants = schema.properties.fields.items.oneOf;
  assert.deepEqual(variants.map((v) => v.properties.type.const), Object.keys(FIELD_KEYS));
  for (const variant of variants) {
    const type = variant.properties.type.const;
    assert.deepEqual(Object.keys(variant.properties), FIELD_KEYS[type], type);
    assert.equal(variant.additionalProperties, false, type);
  }
  const choices = variants.find((v) => v.properties.type.const === 'choices');
  assert.deepEqual(choices.properties.ids.enum, ANSWER_ID_RULES);
  assert.deepEqual(choices.properties.correct.additionalProperties.enum, CORRECT_RULES);
  assert.deepEqual(variants.find((v) => v.properties.type.const === 'heading').properties.level.enum, [2, 3, 4]);
});

async function siteWith(definition) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-block-schema-'));
  await mkdir(path.join(dir, 'components', 'note'), { recursive: true });
  await writeFile(path.join(dir, 'components', 'note', 'note.json'), JSON.stringify(definition));
  try {
    return await readSiteCode(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('`$schema` (a string) is ignored: same pack digest, signature and blocks.json definitions', async () => {
  const plain = { fields: [{ name: 'text', type: 'text', max: null }] };
  const without = await siteWith(plain);
  const withRef = await siteWith({ $schema: '../../.foliwake/schemas/block-1.schema.json', ...plain });
  assert.deepEqual(withRef.issues, []);
  assert.equal(withRef.pack.digest, without.pack.digest);
  assert.equal(withRef.pack.blocks.get('note').signature, without.pack.blocks.get('note').signature);
  assert.deepEqual(withRef.definitions, without.definitions);
});

test('a `$schema` that is not a string stays an unknown key', async () => {
  const site = await siteWith({ $schema: 7, fields: [{ name: 'text', type: 'text' }] });
  assert.deepEqual(site.issues.map((i) => [i.code, i.file, i.pointer]), [['BLOCKS_PACK_INVALID', 'components/note/note.json', '/$schema']]);
});

test('the starters name the schema and pass the engine', async () => {
  for (const file of ['minimal/components/note/note.json', 'examples/components/steps/steps.json', 'examples/components/quiz/quiz.json']) {
    const definition = JSON.parse(await readFile(path.join(STARTERS_ROOT, file), 'utf8'));
    assert.equal(definition.$schema, `../../.foliwake/schemas/${BLOCK_SCHEMA_FILE}`, file);
    assert.deepEqual((await siteWith(definition)).issues, [], file);
  }
});
