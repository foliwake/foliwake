// A test file split into its tests and the rest, so the harness can tell which expectations changed:
// every `test(…)` / `it(…)` call (also `.only`, `.skip`, `.todo`) is one test, named by its first argument and
// the `describe(…)` / `suite(…)` calls around it. The rest is the file without its test statements, printed
// from its syntax tree without comments: comments and most formatting do not count (a block written on one line
// still prints on one line), while literal contents and the structure do (a line break after `return` ends the
// statement, so it changes the printed rest).
import { createHash } from 'node:crypto';

import ts from 'typescript';

const TESTS = new Set(['test', 'it']);
const GROUPS = new Set(['describe', 'suite']);

/** `test`, `test.skip`, … → 'test'; anything else → null. */
function calleeName(call) {
  const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : call.expression;
  return ts.isIdentifier(callee) ? callee.text : null;
}

const isTestCall = (node) => ts.isCallExpression(node) && TESTS.has(calleeName(node));

/** The literal name, else the argument's source (a name built at run time). */
function nameOf(call, file) {
  const [first] = call.arguments;
  if (first === undefined) return '(unnamed)';
  if (ts.isStringLiteralLike(first)) return first.text;
  return first.getText(file);
}

/** A test call, also behind `await` or `void`. */
function testCallOf(node) {
  let inner = node;
  while (ts.isAwaitExpression(inner) || ts.isVoidExpression(inner)) inner = inner.expression;
  return isTestCall(inner) ? inner : null;
}

/** A test call with the `await` / `void` around it: removing one changes when the test runs. */
function withWrappers(call) {
  let node = call;
  while (ts.isAwaitExpression(node.parent) || ts.isVoidExpression(node.parent)) node = node.parent;
  return node;
}

/** Visits `file` and gives each test call with the names of the groups around it to `onTest(call, groups)`. */
function walk(file, onTest) {
  const visit = (node, groups) => {
    if (isTestCall(node)) return onTest(node, groups);
    if (ts.isCallExpression(node) && GROUPS.has(calleeName(node))) groups = [...groups, nameOf(node, file)];
    ts.forEachChild(node, (child) => visit(child, groups));
  };
  visit(file, []);
}

const inStatementList = (node) =>
  ts.isSourceFile(node.parent) ||
  ts.isBlock(node.parent) ||
  ts.isModuleBlock(node.parent) ||
  ts.isCaseOrDefaultClause(node.parent);

/**
 * The file without its tests, printed from the syntax tree without comments. A test statement in a list of
 * statements is dropped, one elsewhere (a loop body) becomes `__test__;`, and a test call inside another expression
 * becomes `__test__`, so adding a test leaves the rest as it was.
 */
function restOf(file) {
  const transformer = (context) => {
    const visit = (node) => {
      if (ts.isExpressionStatement(node) && testCallOf(node.expression)) {
        if (inStatementList(node)) return undefined;
        // Not `;`: `if (c); test()` and `if (c) test()` must stay apart.
        return ts.factory.createExpressionStatement(ts.factory.createIdentifier('__test__'));
      }
      if (isTestCall(node)) return ts.factory.createIdentifier('__test__');
      return ts.visitEachChild(node, visit, context);
    };
    return (root) => ts.visitEachChild(root, visit, context);
  };
  const result = ts.transform(file, [transformer]);
  try {
    return ts.createPrinter({ removeComments: true }).printFile(result.transformed[0]);
  } finally {
    result.dispose();
  }
}

/**
 * A test file's tests by name (their source text) and the rest; null when it does not parse.
 * `{ duplicates }` when two tests share a name: such a file is compared whole.
 */
export function testBlocks(name, text) {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (file.parseDiagnostics.length > 0) return null;
  const tests = new Map();
  const duplicates = new Set();
  walk(file, (call, groups) => {
    const testName = [...groups, nameOf(call, file)].join(' › ');
    if (tests.has(testName)) duplicates.add(testName);
    tests.set(testName, withWrappers(call).getText(file));
  });
  if (duplicates.size > 0) return { duplicates: [...duplicates] };
  return { tests, rest: restOf(file) };
}

/** A short fingerprint of a reviewed change: both sides, so another edit gives another fingerprint. */
export function fingerprint(before, after) {
  return createHash('sha256').update(before).update('\0').update(after).digest('hex').slice(0, 16);
}
