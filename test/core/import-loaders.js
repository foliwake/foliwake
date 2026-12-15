// What loads a module besides import declarations, for the resolved import graph (import-graph.js): `import()`,
// `require` and the requires a file makes (made-requires.js), with the base each resolves from; and the one literal
// a computed specifier's constant holds. And the rule for loaders: which are refused, in every file the guard scans.
import ts from 'typescript';

import { bindingsOf } from './bindings.js';
import { baseOf, madeRequiresOf } from './made-requires.js';

const isOwnRequire = (callee) => ts.isIdentifier(callee) && callee.text === 'require';

export function callKind(node, source) {
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return 'dynamic';
  return isOwnRequire(node.expression) || madeRequiresOf(source).loads.has(node) ? 'require' : null;
}

/**
 * Where a require call resolves from: a made require's base, the file itself for the module's own `require`, or
 * `unknown` when the base cannot be told or `require` is bound to something else.
 */
export function requireBase(node, source) {
  const made = madeRequiresOf(source).loads.get(node);
  if (made !== undefined) return baseOf(made, source) ?? 'unknown';
  return bindingsOf(source, 'require').length === 0 ? source.fileName : 'unknown';
}

const NODE_MODULE = ['node:module', 'module'];
/** All that may be imported from node:module: what the code uses. Production makes requires, nothing else. */
const FROM_NODE_MODULE = {
  production: ['createRequire'],
  testsAndTools: ['builtinModules', 'createRequire', 'isBuiltin', 'register', 'syncBuiltinESMExports'],
};

/** What an edge takes from node:module that is not on the list; null when all of it is, or it takes types only. */
function unlistedFromNodeModule(edge, allowed) {
  if (!NODE_MODULE.includes(edge.specifier) || edge.kind === 'type') return null;
  if (edge.names === null) return 'the whole module';
  if (edge.kind === 'export') return `${edge.names.join(', ')} to export it`;
  const unlisted = edge.names.filter((name) => !allowed.includes(name));
  return unlisted.length === 0 ? null : unlisted.join(', ');
}

/** Why a resolved edge is a loader no file may use, whatever it loads; null when it is not one. */
export function loaderViolation(edge, isProduction) {
  if (edge.to.kind === 'refused-loader') return `uses a loader the guard does not follow: ${edge.to.why}`;
  if (edge.to.kind === 'unknown-base') return 'loads through a require whose base cannot be told';
  const allowed = isProduction ? FROM_NODE_MODULE.production : FROM_NODE_MODULE.testsAndTools;
  const unlisted = unlistedFromNodeModule(edge, allowed);
  return unlisted === null ? null : `may not import ${unlisted} from node:module`;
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
