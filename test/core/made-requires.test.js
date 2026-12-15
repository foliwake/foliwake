// The guard's rule for `createRequire` (made-requires.js): a made require is followed only where it cannot
// change, and every other use is refused with its reason, so that no spelling loads a module unseen.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { edgesOfText, resolveEdgeOf } from './import-graph.js';

const FILE = 'src/bootstrap/launch.js';
const BENCH = './packages/eligibility/dist/bench/index.js';
const IMPORT = "import { createRequire } from 'node:module';\n";
const HERE = 'createRequire(import.meta.url)';
const AT_ROOT = "createRequire(new URL('../../package.json', import.meta.url))";

const landingsOf = (text) => edgesOfText(FILE, text).map((edge) => resolveEdgeOf(FILE, edge));
const refusalsOf = (text) => landingsOf(text).filter((to) => to?.kind === 'refused-loader');

const FOLLOWED = {
  'called at once': `${IMPORT}${AT_ROOT}('${BENCH}');`,
  'bound to one const': `${IMPORT}const load = ${AT_ROOT};\nload('${BENCH}');`,
  'imported under another name': `import { createRequire as make } from 'node:module';
make(new URL('../../package.json', import.meta.url))('${BENCH}');`,
};

for (const [form, text] of Object.entries(FOLLOWED)) {
  test(`followed to the file Node loads: ${form}`, () => {
    assert.deepEqual(refusalsOf(text), []);
    const files = landingsOf(text).map((to) => to.file);
    assert.ok(files.includes('packages/eligibility/src/bench/index.ts'), JSON.stringify(files));
  });
}

test('a path lookup loads nothing: resolve() of a made require is neither an edge nor refused', () => {
  const lookups = [
    `${IMPORT}${AT_ROOT}.resolve('${BENCH}');`,
    `${IMPORT}const load = ${AT_ROOT};\nload.resolve('${BENCH}');`,
  ];
  for (const text of lookups) {
    const [onlyImport, ...rest] = landingsOf(text);
    assert.deepEqual([onlyImport.kind, rest], ['builtin', []], text);
  }
});

const REFUSED = {
  'a let given another require': `let load = ${HERE};\nload = ${AT_ROOT};\nload('${BENCH}');`,
  'a let never reassigned': `let load = ${AT_ROOT};\nload('${BENCH}');`,
  'a late assignment': `let load;\nload = ${AT_ROOT};\nload('${BENCH}');`,
  'an assignment to a property': `const held = {};\nheld.load = ${AT_ROOT};\nheld.load('${BENCH}');`,
  'a made require passed on': `run(${AT_ROOT});`,
  'a bound require passed on': `const load = ${AT_ROOT};\nrun(load);`,
  'a returned require': `function make() {\n  return ${AT_ROOT};\n}\nmake()('${BENCH}');`,
  'an exported require': `export const load = ${AT_ROOT};`,
  'a bound require exported by name': `const load = ${AT_ROOT};\nexport { load };`,
  'a destructured require': `const { main } = ${AT_ROOT};`,
  'an alias of a bound require': `const load = ${AT_ROOT};\nconst other = load;\nother('${BENCH}');`,
  'an alias of createRequire': `const make = createRequire;\nmake(import.meta.url)('${BENCH}');`,
  'createRequire passed on': 'run(createRequire);',
  'createRequire re-exported': 'export { createRequire };',
  'a call through call()': `const load = ${AT_ROOT};\nload.call(null, '${BENCH}');`,
  'two bindings of one name': `const load = ${HERE};
function other() {
  const load = ${AT_ROOT};
  load('${BENCH}');
}`,
  'a shadowed createRequire': `function other(createRequire) {\n  createRequire(1)('${BENCH}');\n}`,
};

for (const [form, body] of Object.entries(REFUSED)) {
  test(`refused, with its reason: ${form}`, () => {
    const refused = refusalsOf(`${IMPORT}${body}`);
    assert.ok(refused.length > 0, 'not refused');
    for (const { why } of refused) assert.match(why, /createRequire/);
  });
}

const OTHER_WAYS_TO_IT = {
  'a namespace import': `import * as node from 'node:module';\nnode.${HERE}('${BENCH}');`,
  'a default import': `import node from 'node:module';\nnode.${HERE}('${BENCH}');`,
  'a name in brackets': `import * as node from 'node:module';\nnode['createRequire'](import.meta.url)('${BENCH}');`,
  'a destructured name in quotes': "import * as node from 'node:module';\nconst { 'createRequire': make } = node;",
  'a destructured dynamic import': "const { createRequire: make } = await import('node:module');",
  'a re-export': "export { createRequire } from 'node:module';",
  'an import from another file': "import { createRequire } from './stamp.js';",
};

for (const [form, text] of Object.entries(OTHER_WAYS_TO_IT)) {
  test(`refused: createRequire taken by ${form}`, () => {
    assert.ok(refusalsOf(text).length > 0, 'not refused');
  });
}

test('a made require with a base that cannot be told lands nowhere known', () => {
  const unknown = [
    `${IMPORT}createRequire(process.cwd())('${BENCH}');`,
    `${IMPORT}class URL {}\n${AT_ROOT}('${BENCH}');`,
  ];
  for (const text of unknown) {
    assert.ok(
      landingsOf(text).some((to) => to.kind === 'unknown-base'),
      text,
    );
  }
});
