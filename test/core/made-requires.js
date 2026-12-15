// The requires a file makes with `createRequire`, for the resolved import graph (import-graph.js). One is followed
// only where it cannot change: `createRequire` is imported by name from node:module, and what it makes is called at
// once, asked for a path with `resolve()` (which loads nothing), or bound to the file's only `const` of its name,
// itself used in those two ways. Every other use is refused with its reason. The guard does not follow a
// require through assignments, calls or other files: code it cannot read is code to write differently.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

import { bindingsOf } from './bindings.js';
import { ROOT } from './code-shape.js';

const NAME = 'createRequire';
const NODE_MODULE = new Set(['node:module', 'module']);
const toPosix = (file) => file.split(path.sep).join('/');

const REASONS = {
  maker: `${NAME} must be imported by name from node:module and called there and then`,
  made: `what ${NAME} makes must be called, asked to resolve(), or bound to this file's only const of its name`,
  bound: `a require made by ${NAME} may only be called or asked to resolve()`,
};

// ---------------------------------------------------------------- where a name stands

function nodesOf(source) {
  const nodes = [];
  const visit = (node) => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return nodes;
}

/** Whether an identifier only names a member (`x.load`, `{ load: 1 }`), so that it refers to no binding. */
function isMemberName(node) {
  const { parent } = node;
  if (ts.isBindingElement(parent)) return parent.propertyName === node;
  const isMember =
    ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isClassElement(parent);
  return (isMember || ts.isTypeElement(parent)) && parent.name === node;
}

/** Whether a string names a member: `x['load']`, `{ 'load': y }`. Any other string is only text. */
const isMemberString = (node) =>
  ts.isStringLiteralLike(node) &&
  (ts.isElementAccessExpression(node.parent) || ts.isBindingElement(node.parent) || isMemberName(node));

const isCalled = (node) => ts.isCallExpression(node.parent) && node.parent.expression === node;

/** Whether `node` is the require of a path lookup: `node.resolve(...)`. */
function isLookup(node) {
  const { parent } = node;
  return ts.isPropertyAccessExpression(parent) && parent.name.text === 'resolve' && isCalled(parent);
}

/** The local names of the `createRequire` specifiers imported from node:module, each with its specifier. */
function importedMakers(nodes) {
  const isMaker = (node) =>
    ts.isImportSpecifier(node) &&
    (node.propertyName ?? node.name).text === NAME &&
    NODE_MODULE.has(node.parent.parent.parent.moduleSpecifier.text);
  return new Map(nodes.filter(isMaker).map((specifier) => [specifier.name.text, specifier]));
}

/** The name of the `const`, not exported, that a made require is bound to; else null. */
function boundConst(made) {
  const declaration = made.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return null;
  const list = declaration.parent;
  const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
  const isExported = (list.parent.modifiers ?? []).some((each) => each.kind === ts.SyntaxKind.ExportKeyword);
  return isConst && !isExported ? declaration.name : null;
}

// ---------------------------------------------------------------- the requires of a file

/**
 * Follows one made require into `found`: its loads, or the reason it is refused. Any other place its name stands
 * in is refused too, another declaration included, so a shadowing binding never passes for this one.
 */
function followMade(made, nodes, found) {
  const refuse = (node, why) => found.refused.push({ node, why });
  if (isCalled(made)) return found.loads.set(made.parent, made);
  if (isLookup(made)) return undefined;
  const bound = boundConst(made);
  if (bound === null) return refuse(made, REASONS.made);
  const isUse = (node) => ts.isIdentifier(node) && node.text === bound.text && node !== bound && !isMemberName(node);
  for (const use of nodes.filter(isUse)) {
    if (isCalled(use)) found.loads.set(use.parent, made);
    else if (!isLookup(use)) refuse(use, REASONS.bound);
  }
  return undefined;
}

function readMadeRequires(source) {
  const nodes = nodesOf(source);
  const makers = importedMakers(nodes);
  const found = { loads: new Map(), refused: [] };
  const isOwnImport = (node) => [...makers.values()].includes(node.parent);
  for (const node of nodes) {
    const isName = ts.isIdentifier(node) || isMemberString(node);
    const isMaker = ts.isIdentifier(node) && makers.has(node.text) && !isMemberName(node);
    if (!isName || (node.text !== NAME && !isMaker) || isOwnImport(node)) continue;
    if (!isMaker || !isCalled(node)) found.refused.push({ node, why: REASONS.maker });
    else followMade(node.parent, nodes, found);
  }
  return found;
}

const readFiles = new WeakMap();

/**
 * The requires `source` makes: `loads`, each call that loads a module with the `createRequire(...)` call behind
 * it, and `refused`, each use the guard does not follow, with why.
 */
export function madeRequiresOf(source) {
  if (!readFiles.has(source)) readFiles.set(source, readMadeRequires(source));
  return readFiles.get(source);
}

// ---------------------------------------------------------------- what a made require resolves from

const isImportMetaUrl = (node) =>
  ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.name.text === 'url';

/** Whether `URL` is Node's own here: bound by nothing in the file but an import. */
const isNodeUrl = (source) => bindingsOf(source, 'URL').every((binding) => ts.isImportSpecifier(binding));

/**
 * The file a made require resolves from, repository-relative: `import.meta.url`, or `new URL('<literal>',
 * import.meta.url)` (a directory URL resolves as a file in it, as Node does). Null when it cannot be told.
 */
export function baseOf(made, source) {
  const file = source.fileName;
  const [argument] = made.arguments;
  if (argument && isImportMetaUrl(argument)) return file;
  const isNew = argument !== undefined && ts.isNewExpression(argument);
  const isUrl = isNew && argument.expression.getText(source) === 'URL' && isNodeUrl(source);
  const [target, against] = isUrl ? (argument.arguments ?? []) : [];
  if (!target || !ts.isStringLiteralLike(target) || !against || !isImportMetaUrl(against)) return null;
  const url = new URL(target.text, pathToFileURL(path.join(ROOT, file)));
  const base = url.pathname.endsWith('/') ? new URL('noop.js', url) : url;
  return toPosix(path.relative(ROOT, fileURLToPath(base)));
}
