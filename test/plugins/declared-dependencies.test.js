// Every connector shipped with the engine declares its own runtime
// dependencies, so it never works only because the
// engine happens to depend on the same package (Drupal's parse5 is also an
// engine dependency).
//
// 1. Static: every runtime import of each connector's published files
//    (package.json "exports" entry plus "files"; tests excluded) — static
//    import, export … from, dynamic import(), require() — names a node:
//    builtin, a relative file that is itself published, or a package in that
//    connector's "dependencies" or "peerDependencies" (foliwake only as a
//    peer). Type-only imports (`import type`, JSDoc `{import('x')}`) are not
//    runtime imports and are ignored: the TypeScript parser walks the code,
//    not the comments.
// 2. Resolution (pnpm workspace): each declared package resolves from the
//    connector's own node_modules — the first directory Node's lookup reaches
//    from the connector's files — not from the engine root's node_modules,
//    and that directory holds nothing undeclared.
// Always on, offline, no install. The isolated-install proof (four `pnpm
// pack` tarballs installed outside the checkout) is the opt-in
// FOLIWAKE_PACK_TEST / FOLIWAKE_GDOCS_PACK_TEST tests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SHIPPED_CONNECTORS } from '../../dist/sources/registry.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ts = createRequire(import.meta.url)('typescript');
const BUILTINS = new Set(builtinModules);
const CODE = /\.(?:m|c)?js$/;
const TEST_FILE = /(?:^|[/\\])(?:test|tests|__tests__)(?:[/\\]|$)|\.test\.(?:m|c)?js$/;

/** Runtime module specifiers of one JavaScript source; `computed` lists dynamic imports/requires without a string literal. */
function runtimeSpecifiers(text, fileName = 'module.js') {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found = [];
  const computed = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const required = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (dynamic || required) {
        const [arg] = node.arguments;
        if (arg && ts.isStringLiteralLike(arg)) found.push(arg.text);
        else computed.push(`${fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { found, computed };
}

const packageOf = (specifier) => (specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]);
const isRelative = (specifier) => specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(child, out);
    else out.push(child);
  }
  return out;
}

// The connector's published code: the "exports"/"main" entry and everything under "files" (negations honoured), tests excluded.
function publishedCode(dir, manifest) {
  const files = new Set();
  const entries = typeof manifest.exports === 'string' ? [manifest.exports] : Object.values(manifest.exports ?? {}).flatMap((v) => (typeof v === 'string' ? [v] : Object.values(v)));
  for (const entry of [...entries, ...(manifest.main ? [manifest.main] : [])]) files.add(path.resolve(dir, entry));
  for (const pattern of manifest.files ?? []) {
    if (pattern.startsWith('!')) continue;
    const target = path.resolve(dir, pattern);
    let stats;
    try {
      stats = statSync(target);
    } catch {
      continue;
    }
    for (const file of stats.isDirectory() ? walk(target) : [target]) files.add(file);
  }
  for (const pattern of (manifest.files ?? []).filter((p) => p.startsWith('!'))) {
    const excluded = path.resolve(dir, pattern.slice(1));
    for (const file of [...files]) if (file === excluded || file.startsWith(`${excluded}${path.sep}`)) files.delete(file);
  }
  return [...files].filter((f) => CODE.test(f) && !TEST_FILE.test(path.relative(dir, f))).sort();
}

const connectors = Object.entries(SHIPPED_CONNECTORS).map(([id, name]) => {
  const dir = path.join(REPO, 'plugins', id);
  const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return { id, name, dir, manifest };
});

test('the scanner: static, re-export, dynamic and require imports count; `import type` and JSDoc type imports do not', () => {
  const { found, computed } = runtimeSpecifiers(`
    /** @typedef {import('jsdoc-only').T} T */
    /** @param {import("jsdoc-param").P} p */
    import type { X } from 'type-only';
    export type { Y } from 'type-only-export';
    import a from 'static-default';
    import { b } from '@scope/static-named/sub';
    import 'side-effect';
    export { c } from 're-export';
    export * from 're-export-all';
    const d = await import('dynamic');
    const e = require('required');
    const f = await import(someName);
    // import 'commented-out';
    const s = "import 'in-a-string'";
  `);
  assert.deepEqual(found, ['static-default', '@scope/static-named/sub', 'side-effect', 're-export', 're-export-all', 'dynamic', 'required']);
  assert.equal(computed.length, 1);
  assert.equal(packageOf('@scope/static-named/sub'), '@scope/static-named');
  assert.equal(packageOf('foliwake/plugin-helpers'), 'foliwake');
});

for (const { id, name, dir, manifest } of connectors) {
  test(`${name}: every runtime import of its published files is declared (dependencies / peerDependencies) or a node: builtin; relative imports stay in the published files`, () => {
    assert.equal(manifest.name, name);
    const files = publishedCode(dir, manifest);
    assert.ok(files.length > 0, 'published code found');
    const published = new Set(files);
    const dependencies = Object.keys(manifest.dependencies ?? {});
    const peers = Object.keys(manifest.peerDependencies ?? {});
    const problems = [];
    const used = new Set();
    for (const file of files) {
      const where = path.relative(REPO, file);
      const { found, computed } = runtimeSpecifiers(readFileSync(file, 'utf8'), where);
      for (const c of computed) problems.push(`${c}: a computed import cannot be checked`);
      for (const specifier of found) {
        if (specifier.startsWith('node:') || BUILTINS.has(specifier)) continue;
        if (isRelative(specifier)) {
          const target = path.resolve(path.dirname(file), specifier);
          if (!published.has(target)) problems.push(`${where}: imports ${specifier}, which is not a published file`);
          continue;
        }
        const pkg = packageOf(specifier);
        used.add(pkg);
        if (pkg === 'foliwake') {
          if (!peers.includes('foliwake')) problems.push(`${where}: imports ${specifier}; foliwake must be a peerDependency`);
          if (dependencies.includes('foliwake')) problems.push(`${where}: foliwake must not be a dependency (peer only)`);
        } else if (!dependencies.includes(pkg) && !peers.includes(pkg)) {
          problems.push(`${where}: imports ${specifier}, but ${pkg} is not in ${name}'s dependencies or peerDependencies`);
        }
      }
    }
    assert.deepEqual(problems, []);
    assert.ok(peers.includes('foliwake'), `${name} declares the engine as a peer`);
    if (id === 'drupal') {
      assert.ok(used.has('parse5'), 'the Drupal connector imports parse5 at runtime');
      assert.equal(manifest.dependencies?.parse5, '7.3.0', 'and declares it itself (pinned), not through the engine');
    }
  });

  test(`${name}: each declared package resolves from the connector's own node_modules (not the engine root's); nothing undeclared is linked there`, () => {
    const own = path.join(dir, 'node_modules');
    const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})].sort();
    for (const pkg of declared) {
      const link = path.join(own, ...pkg.split('/'));
      let real;
      try {
        real = realpathSync(link);
      } catch {
        assert.fail(`${pkg} is not in ${path.relative(REPO, own)}: it would resolve from a parent directory (the engine root) instead. Run pnpm install.`);
      }
      // Node's lookup from any published file reaches this directory first: no node_modules lies between.
      for (const file of publishedCode(dir, manifest)) {
        for (let d = path.dirname(file); d !== dir; d = path.dirname(d)) {
          assert.throws(() => statSync(path.join(d, 'node_modules', ...pkg.split('/'))), `${path.relative(REPO, d)} must not hold its own ${pkg}`);
        }
      }
      if (pkg === 'foliwake') assert.equal(real, realpathSync(REPO), 'the peer is this engine (workspace link)');
    }
    const linked = readdirSync(own, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.'))
      .flatMap((e) => (e.name.startsWith('@') ? readdirSync(path.join(own, e.name)).map((n) => `${e.name}/${n}`) : [e.name]))
      .sort();
    assert.deepEqual(linked, declared, `${path.relative(REPO, own)} holds exactly the declared packages`);
  });
}
