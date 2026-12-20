// A test file split into its tests and the rest, so the harness can tell which expectations changed:
// every `test(…)` / `it(…)` call (also `.only`, `.skip`, `.todo`) is one test, named by its first argument and
// the `describe(…)` / `suite(…)` calls around it; the rest is every other token of the file. Tokens keep their
// text whole (string and template contents included); only the space and comments between tokens are dropped,
// so a new test leaves the rest unchanged and a changed literal does not.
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

/** Visits `file`: test calls go to `onTest(call, groups)`, every other token to `onToken(text)`. */
function walk(file, { onTest, onToken }) {
  const visit = (node, groups) => {
    const call = ts.isExpressionStatement(node) ? node.expression : node;
    if (isTestCall(call)) return onTest(call, groups);
    if (ts.isCallExpression(node) && GROUPS.has(calleeName(node))) groups = [...groups, nameOf(node, file)];
    const children = node.getChildren(file);
    if (children.length === 0 && node.kind !== ts.SyntaxKind.EndOfFileToken) onToken(node.getText(file));
    for (const child of children) visit(child, groups);
  };
  visit(file, []);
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
  const tokens = [];
  walk(file, {
    onTest: (call, groups) => {
      const testName = [...groups, nameOf(call, file)].join(' › ');
      if (tests.has(testName)) duplicates.add(testName);
      tests.set(testName, call.getText(file));
    },
    onToken: (token) => tokens.push(token),
  });
  if (duplicates.size > 0) return { duplicates: [...duplicates] };
  return { tests, rest: JSON.stringify(tokens) };
}

/** A short fingerprint of a reviewed change: both sides, so another edit gives another fingerprint. */
export function fingerprint(before, after) {
  return createHash('sha256').update(before).update('\0').update(after).digest('hex').slice(0, 16);
}
