// The CLI boundary: the shared
// content operation, its openers, the cache purger and the refresh message live
// outside the CLI. No module outside src/cli/ may import the CLI command module;
// the remaining imports of other CLI modules are listed (outside R1's scope).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');

// Known imports of other CLI modules from outside src/cli/ (not part of R1).
const KNOWN = new Set([]);

async function sources(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(file)));
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(file);
  }
  return out;
}

// Every module specifier of a file as TypeScript's parser sees it: static imports (also type-only and
// side-effect imports), `export … from`, dynamic import() and require(); comments and strings are not imports.
const specifiers = (text) => ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName);

// The relative imports of `file` that resolve into src/cli/.
function cliImports(file, text) {
  const cli = path.join(SRC, 'cli') + path.sep;
  return specifiers(text).filter((spec) => spec.startsWith('.') && path.resolve(path.dirname(file), spec).startsWith(cli));
}

test('the import scan sees every import form and nothing else', () => {
  const text = [
    "import '../cli/commands.js';",
    "import { a } from '../cli/commands.js';",
    "import type { B } from '../cli/commands.js';",
    "export { c } from '../cli/commands.js';",
    "const d = await import('../cli/commands.js');",
    "const e = require('../cli/commands.js');",
    "import { f } from '../operations/content-operation.js';",
    "// import '../cli/commands.js' in a comment",
    "const g = '../cli/commands.js';",
  ].join('\n');
  assert.deepEqual(cliImports(path.join(SRC, 'admin', 'x.ts'), text), Array(6).fill('../cli/commands.js'));
  assert.deepEqual(cliImports(path.join(SRC, 'admin', 'nested', 'x.ts'), "import '../../cli/main.js';"), ['../../cli/main.js']);
});

test('no module outside src/cli/ imports src/cli/commands; other CLI imports are only the known ones', async () => {
  const found = [];
  for (const file of await sources(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    if (rel.startsWith('cli/')) continue;
    for (const spec of cliImports(file, await readFile(file, 'utf8'))) found.push(`${rel} → ${spec}`);
  }
  assert.deepEqual(found.filter((f) => f.includes('/cli/commands')), [], 'shared code must not depend on the CLI command module');
  assert.deepEqual(found.filter((f) => !KNOWN.has(f)), [], 'a new import of a CLI module from outside src/cli/');
  assert.deepEqual(found.sort(), [...KNOWN].sort(), 'the known exceptions are still the only ones (drop an entry when it goes)');
});
