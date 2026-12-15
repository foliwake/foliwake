// What loads a module besides import declarations, for the resolved import graph (import-graph.js): `import()`,
// `require`, and requires made by `createRequire` with the base they resolve from; and the one literal a
// computed specifier's constant holds. Binding analysis is conservative: a name with more than one binding in
// the file is treated as unknown, never guessed.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

import { ROOT } from './code-shape.js';

const toPosix = (file) => file.split(path.sep).join('/');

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

/** A made require whose binding cannot be told: one of several bindings of its name, in some scope. */
const AMBIGUOUS = Symbol('ambiguous');

/**
 * The `createRequire(...)` call that made `callee`; null for the module's own `require`; AMBIGUOUS when the
 * name has other bindings than one made require (any could be the one in scope: conservative, as constantOf).
 */
function maker(callee, source) {
  if (isCreateRequireCall(callee, source)) return callee;
  if (!ts.isIdentifier(callee)) return null;
  const bindings = bindingsOf(source, callee.text);
  const [only] = bindings;
  const isMade =
    bindings.length === 1 && ts.isVariableDeclaration(only) && isCreateRequireCall(only.initializer, source);
  if (isMade) return only.initializer;
  return callee.text === 'require' && bindings.length === 0 ? null : AMBIGUOUS;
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
export function requireBase(node, source) {
  const made = maker(node.expression, source);
  if (made === null) return source.fileName;
  if (made === AMBIGUOUS) return 'unknown';
  return baseOf(made, source.fileName) ?? 'unknown';
}

export function callKind(node, source) {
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
export function constantOf(argument, source) {
  if (!argument || !ts.isIdentifier(argument)) return null;
  const bindings = bindingsOf(source, argument.text);
  return bindings.length === 1 && isConstLiteral(bindings[0]) ? bindings[0].initializer.text : null;
}
