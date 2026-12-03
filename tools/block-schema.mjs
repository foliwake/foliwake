#!/usr/bin/env node
// `pnpm blocks:schema`: writes site-kit/block-1.schema.json from the engine's
// block validator tables (src/blocks/schema.ts). test/blocks/schema.test.js
// fails when the committed file differs.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { BLOCK_SCHEMA_FILE, blockSchemaText } = await import('../dist/blocks/schema.js');
const target = fileURLToPath(new URL(`../site-kit/${BLOCK_SCHEMA_FILE}`, import.meta.url));
writeFileSync(target, blockSchemaText());
console.log(`wrote site-kit/${BLOCK_SCHEMA_FILE}`);
