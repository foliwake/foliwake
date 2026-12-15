// The resolved import graph of the repository, for the architecture guards. Every import, re-export, dynamic
// `import()`, `require` and type import of a file is read from its syntax tree and resolved to the file it lands
// on: through relative paths, the workspace's package names and their `exports` maps, tsconfig path aliases,
// and built `dist/` paths, which are mapped back to their sources. An edge is judged by where it lands, so a
// re-export through a third file, an alias or a `dist/` path cannot hide it.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

import { ROOT } from './code-shape.js';

const SOURCE = /\.(ts|tsx|mts|js|mjs|cjs)$/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.git']);
const CANDIDATE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs'];
const CONDITIONS = ['import', 'node', 'default', 'require', 'types'];
const BUILTINS = new Set(builtinModules);

const REAL_ROOT = realpathSync(ROOT);
const toPosix = (file) => file.split(path.sep).join('/');
const relativeOf = (absolute) => toPosix(path.relative(ROOT, absolute));
/**
 * A path with every link followed (a workspace link under node_modules is its package directory). A path that
 * does not exist (an unbuilt `dist/` file) is resolved through its deepest existing directory.
 */
function canonicalOf(absolute) {
  let existing = absolute;
  while (!existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const real = path.join(realpathSync(existing), path.relative(existing, absolute));
  return toPosix(path.relative(REAL_ROOT, real));
}
const isFile = (absolute) => existsSync(absolute) && statSync(absolute).isFile();

/** Every source file under `dir` (repository-relative), declarations, dependencies and build output aside. */
export function sourceFiles(dir) {
  const absolute = path.join(ROOT, dir);
  if (!existsSync(absolute)) return [];
  const files = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const child = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...sourceFiles(child));
    else if (SOURCE.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(child);
  }
  return files.sort();
}

// ---------------------------------------------------------------- edges of one file

function scriptKindOf(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  return /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

const lineOf = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

function importedNames(clause) {
  if (!clause) return [];
  const names = clause.name ? ['default'] : [];
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) return null;
  for (const element of bindings?.elements ?? []) names.push((element.propertyName ?? element.name).text);
  return names;
}

function exportedNames(clause) {
  if (!clause || !ts.isNamedExports(clause)) return null;
  return clause.elements.map((element) => (element.propertyName ?? element.name).text);
}

/** A static edge: an import or re-export declaration with its literal specifier and the names it takes. */
function declarationEdge(node, source) {
  const line = lineOf(source, node);
  if (ts.isImportDeclaration(node)) {
    const names = importedNames(node.importClause);
    return { kind: 'import', specifier: node.moduleSpecifier.text, names, line };
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
    return { kind: 'export', specifier: node.moduleSpecifier.text, names: exportedNames(node.exportClause), line };
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return { kind: 'require', specifier: node.moduleReference.expression.text, names: null, line };
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return { kind: 'type', specifier: node.argument.literal.text, names: null, line };
  }
  return null;
}

/** A name for `createRequire`: itself, or an import of it under another name. */
function isCreateRequireName(identifier, source) {
  if (identifier.text === 'createRequire') return true;
  const isImportOf = (binding) =>
    ts.isImportSpecifier(binding) && (binding.propertyName ?? binding.name).text === 'createRequire';
  return bindingsOf(source, identifier.text).some(isImportOf);
}

/** `createRequire(...)`, under any imported name, or `module.createRequire(...)`: a call that makes a require. */
function isCreateRequireCall(expression, source) {
  if (!expression || !ts.isCallExpression(expression)) return false;
  const callee = expression.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === 'createRequire';
  return ts.isIdentifier(callee) && isCreateRequireName(callee, source);
}

/** Whether `callee` loads a module the way `require` does: `require`, a made require, or one bound to a name. */
function isRequireCallee(callee, source) {
  if (isCreateRequireCall(callee, source)) return true;
  if (!ts.isIdentifier(callee)) return false;
  if (callee.text === 'require') return true;
  const isMade = (binding) => ts.isVariableDeclaration(binding) && isCreateRequireCall(binding.initializer, source);
  return bindingsOf(source, callee.text).some(isMade);
}

/** The `createRequire(...)` call that made `callee`, when it is a made require; else null. */
function maker(callee, source) {
  if (isCreateRequireCall(callee, source)) return callee;
  if (!ts.isIdentifier(callee)) return null;
  const made = bindingsOf(source, callee.text).find(
    (binding) => ts.isVariableDeclaration(binding) && isCreateRequireCall(binding.initializer, source),
  );
  return made?.initializer ?? null;
}

const isImportMetaUrl = (node) =>
  ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.name.text === 'url';

/**
 * The file a made require resolves from, repository-relative: `import.meta.url`, or `new URL('<literal>',
 * import.meta.url)` (a directory URL resolves as a file in it, as Node does). Null when it cannot be told.
 */
function baseOf(made, file) {
  const [argument] = made.arguments;
  if (argument && isImportMetaUrl(argument)) return file;
  const isUrl = argument && ts.isNewExpression(argument) && argument.expression.getText() === 'URL';
  const [target, against] = isUrl ? (argument.arguments ?? []) : [];
  if (!target || !ts.isStringLiteralLike(target) || !against || !isImportMetaUrl(against)) return null;
  const url = new URL(target.text, pathToFileURL(path.join(ROOT, file)));
  const base = url.pathname.endsWith('/') ? new URL('noop.js', url) : url;
  return toPosix(path.relative(ROOT, fileURLToPath(base)));
}

/** Where a require call resolves from: the file itself, a made require's base, or `unknown`. */
function requireBase(node, source) {
  const made = maker(node.expression, source);
  if (made === null) return source.fileName;
  return baseOf(made, source.fileName) ?? 'unknown';
}

function callKind(node, source) {
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return 'dynamic';
  return isRequireCallee(node.expression, source) ? 'require' : null;
}

/** The identifier a declaration binds, when it binds one by name (parameters and patterns included). */
function boundName(node) {
  const isDeclaration =
    ts.isVariableDeclaration(node) ||
    ts.isParameter(node) ||
    ts.isBindingElement(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isImportClause(node) ||
    ts.isImportSpecifier(node) ||
    ts.isNamespaceImport(node) ||
    ts.isImportEqualsDeclaration(node);
  return isDeclaration && node.name && ts.isIdentifier(node.name) ? node.name.text : null;
}

/** Every declaration in the file that binds `name`, in any scope. */
function bindingsOf(source, name) {
  const found = [];
  const visit = (node) => {
    if (boundName(node) === name) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const isConstLiteral = (node) =>
  ts.isVariableDeclaration(node) &&
  ts.isVariableDeclarationList(node.parent) &&
  (node.parent.flags & ts.NodeFlags.Const) !== 0 &&
  node.initializer !== undefined &&
  ts.isStringLiteralLike(node.initializer);

/**
 * The string a computed specifier's identifier holds: only when the file has exactly one binding of that name
 * and it is a `const` with a string literal. Any other binding (a parameter, a `let`, a loop variable, an inner
 * `const`) could shadow it, so the constant is then unknown (null): conservative, without scope analysis.
 */
function constantOf(argument, source) {
  if (!argument || !ts.isIdentifier(argument)) return null;
  const bindings = bindingsOf(source, argument.text);
  return bindings.length === 1 && isConstLiteral(bindings[0]) ? bindings[0].initializer.text : null;
}

/**
 * A call edge: `import(x)` or `require(x)`. A specifier that is not a string literal is `null`: computed. A
 * computed one that is an identifier bound to a `const` string literal carries that string as `constant`.
 */
function callEdge(node, source) {
  if (!ts.isCallExpression(node)) return null;
  const kind = callKind(node, source);
  if (!kind) return null;
  const [argument] = node.arguments;
  const isLiteral = argument !== undefined && ts.isStringLiteralLike(argument);
  const specifier = isLiteral ? argument.text : null;
  const expression = argument ? argument.getText(source) : '';
  const constant = isLiteral ? null : constantOf(argument, source);
  const base = kind === 'require' ? requireBase(node, source) : source.fileName;
  return { kind, specifier, names: null, line: lineOf(source, node), expression, constant, base };
}

/** Every edge of a file, in source order. */
export function edgesOf(file) {
  return edgesOfText(file, readFileSync(path.join(ROOT, file), 'utf8'));
}

/** Every edge of `text` read as the source of `file`. */
export function edgesOfText(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const edges = [];
  const visit = (node) => {
    const edge = declarationEdge(node, source) ?? callEdge(node, source);
    if (edge) edges.push(edge);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edges;
}

// ---------------------------------------------------------------- the workspace

function readJson(absolute) {
  return JSON.parse(readFileSync(absolute, 'utf8'));
}

function workspaceDirs() {
  const dirs = ['.'];
  for (const parent of ['packages', 'plugins']) {
    for (const entry of readdirSync(path.join(ROOT, parent), { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(`${parent}/${entry.name}`);
    }
  }
  return dirs.filter((dir) => existsSync(path.join(ROOT, dir, 'package.json')));
}

/** The workspace packages by name: their directory and manifest. The engine itself is `foliwake`. */
export const WORKSPACE = new Map(
  workspaceDirs().map((dir) => {
    const manifest = readJson(path.join(ROOT, dir, 'package.json'));
    return [manifest.name, { dir, manifest }];
  }),
);

/** The tsconfig `paths` aliases of the projects that have them: a prefix, where it points, and its project. */
function pathAliases() {
  const aliases = [];
  for (const dir of ['.', 'admin-ui', ...workspaceDirs()]) {
    const config = path.join(ROOT, dir, 'tsconfig.json');
    if (!existsSync(config)) continue;
    const { config: parsed } = ts.readConfigFile(config, ts.sys.readFile);
    const options = parsed?.compilerOptions ?? {};
    const base = path.join(ROOT, dir, options.baseUrl ?? '.');
    for (const [pattern, [target]] of Object.entries(options.paths ?? {})) {
      const prefix = pattern.replace(/\*$/, '');
      aliases.push({ scope: dir === '.' ? '' : `${dir}/`, prefix, target: path.join(base, target.replace(/\*$/, '')) });
    }
  }
  return aliases;
}

const ALIASES = pathAliases();

// ---------------------------------------------------------------- resolution

/** The workspace package a path is in: the deepest package directory that contains it. */
function packageOfPath(relative) {
  let found = null;
  for (const [name, { dir }] of WORKSPACE) {
    const inside = dir === '.' || relative.startsWith(`${dir}/`);
    if (inside && (found === null || dir.length > found.dir.length)) found = { name, dir };
  }
  return found;
}

/** A built file mapped to its source: `<package>/dist/x.js` or `x.d.ts` is `<package>/src/x.ts`, if it exists. */
function sourceOfBuilt(relative) {
  const owner = packageOfPath(relative);
  const prefix = owner.dir === '.' ? 'dist/' : `${owner.dir}/dist/`;
  if (!relative.startsWith(prefix)) return relative;
  const rest = relative
    .slice(prefix.length)
    .replace(/\.d\.ts$/, '.js')
    .replace(/\.(js|mjs)$/, '');
  const base = path.join(ROOT, owner.dir, 'src', rest);
  const found = CANDIDATE_EXTENSIONS.map((extension) => `${base}${extension}`).find(isFile);
  return found ? relativeOf(found) : relative;
}

/** The file a path names, trying the source extensions and `index` the way TypeScript and Node do. */
function fileAt(absolute) {
  const bare = absolute.replace(/\.(js|mjs|cjs)$/, '');
  const candidates = [absolute, ...CANDIDATE_EXTENSIONS.map((extension) => `${bare}${extension}`)];
  candidates.push(...CANDIDATE_EXTENSIONS.map((extension) => path.join(absolute, `index${extension}`)));
  const found = candidates.find(isFile);
  return sourceOfBuilt(canonicalOf(found ?? absolute));
}

function conditionalTarget(value) {
  if (typeof value === 'string' || value === null) return value;
  for (const condition of CONDITIONS) {
    if (value[condition] !== undefined) return conditionalTarget(value[condition]);
  }
  return null;
}

/** The target of a subpath in an `exports` map, with `*` patterns; null when the map does not export it. */
function exportedTarget(exports, subpath) {
  if (typeof exports === 'string' || !Object.keys(exports).some((key) => key.startsWith('.'))) {
    return subpath === '.' ? conditionalTarget(exports) : null;
  }
  if (Object.hasOwn(exports, subpath)) return conditionalTarget(exports[subpath]);
  for (const [key, value] of Object.entries(exports)) {
    const [head, tail] = key.split('*');
    const matches = tail !== undefined && subpath.startsWith(head) && subpath.endsWith(tail);
    if (matches)
      return conditionalTarget(value)?.replace('*', subpath.slice(head.length, subpath.length - tail.length));
  }
  return null;
}

function splitBare(specifier) {
  const parts = specifier.split('/');
  const length = specifier.startsWith('@') ? 2 : 1;
  const rest = parts.slice(length).join('/');
  return { name: parts.slice(0, length).join('/'), subpath: rest ? `./${rest}` : '.' };
}

/** A workspace package's subpath: through its `exports` map, or by path when the map does not export it. */
function resolveWorkspace(name, subpath) {
  const { dir, manifest } = WORKSPACE.get(name);
  const target = manifest.exports ? exportedTarget(manifest.exports, subpath) : null;
  const viaExports = target !== null && target !== undefined;
  const fallback = subpath === '.' ? (manifest.main ?? 'index.js') : subpath;
  const file = fileAt(path.join(ROOT, dir, viaExports ? target : fallback));
  return { kind: 'file', file, package: name, subpath, viaExports };
}

function resolveAlias(from, specifier) {
  const alias = ALIASES.find((entry) => from.startsWith(entry.scope) && specifier.startsWith(entry.prefix));
  if (!alias) return null;
  return { kind: 'file', file: fileAt(path.join(alias.target, specifier.slice(alias.prefix.length))) };
}

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** Modules of a runtime: Node's, and the Workers runtime's (`cloudflare:workers`). */
const RUNTIME_SCHEMES = ['node:', 'cloudflare:'];
const isRuntimeModule = (specifier) =>
  RUNTIME_SCHEMES.some((scheme) => specifier.startsWith(scheme)) || BUILTINS.has(specifier.split('/')[0]);

/**
 * A relative, absolute or `file:` specifier read as Node reads it: a URL, so percent escapes are decoded and a
 * query or fragment is dropped. Any other scheme (`data:`, `https:`) is a `url` edge: no file of the repository.
 */
function resolveUrl(specifier, from = null) {
  const base = from === null ? undefined : pathToFileURL(path.join(ROOT, from));
  const url = new URL(specifier, base);
  if (url.protocol !== 'file:') return { kind: 'url', specifier };
  return { kind: 'file', file: fileAt(fileURLToPath(url)) };
}

/**
 * Where an edge of `from` lands: `{ kind: 'file', file, package?, subpath?, viaExports? }` for a file of this
 * repository, `builtin` for a Node module, `external` for a dependency outside the workspace.
 */
export function resolveEdge(from, specifier) {
  if (isRuntimeModule(specifier)) return { kind: 'builtin', specifier };
  if (URL_SCHEME.test(specifier)) return resolveUrl(specifier);
  if (specifier.startsWith('.') || specifier.startsWith('/')) return resolveUrl(specifier, from);
  const aliased = resolveAlias(from, specifier);
  if (aliased) return aliased;
  const { name, subpath } = splitBare(specifier);
  if (WORKSPACE.has(name)) return resolveWorkspace(name, subpath);
  return { kind: 'external', specifier };
}

/** The resolved edges of a file: each edge with where it lands (`to`), computed ones with `to: null`. */
/** Where one edge of `file` lands. */
export function resolveEdgeOf(file, edge) {
  if (edge.specifier === null) return null;
  if (edge.base === 'unknown') return { kind: 'unknown-base', specifier: edge.specifier };
  return resolveEdge(edge.base ?? file, edge.specifier);
}

export function resolvedEdgesOf(file) {
  return edgesOf(file).map((edge) => ({
    ...edge,
    to: resolveEdgeOf(file, edge),
  }));
}

/** The files reached from `roots` by following edges that land on files of the repository, roots included. */
export function reachableFrom(roots, edgesOfFile) {
  const reached = new Set(roots);
  const pending = [...roots];
  while (pending.length > 0) {
    const file = pending.pop();
    for (const edge of edgesOfFile(file)) {
      const target = edge.to?.kind === 'file' ? edge.to.file : null;
      if (target === null || reached.has(target) || !isFile(path.join(ROOT, target))) continue;
      reached.add(target);
      pending.push(target);
    }
  }
  return reached;
}
