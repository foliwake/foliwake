// A test file split into its tests and the rest, so the harness can tell which expectations changed:
// every `test(…)` / `it(…)` call (also `.only`, `.skip`, `.todo`) is one test, named by its first argument and
// the `describe(…)` / `suite(…)` calls around it; the rest is the file without those calls.
import { createHash } from 'node:crypto';

import ts from 'typescript';

const TESTS = new Set(['test', 'it']);
const GROUPS = new Set(['describe', 'suite']);

/** `test`, `test.skip`, … → 'test'; anything else → null. */
function calleeName(call) {
  const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : call.expression;
  return ts.isIdentifier(callee) ? callee.text : null;
}

/** The literal name, else the argument's source (a name built at run time). */
function nameOf(call, file) {
  const [first] = call.arguments;
  if (first === undefined) return '(unnamed)';
  if (ts.isStringLiteralLike(first)) return first.text;
  return first.getText(file);
}

function uniqueName(seen, name) {
  const count = (seen.get(name) ?? 0) + 1;
  seen.set(name, count);
  return count === 1 ? name : `${name} #${count}`;
}

/** The test calls of `file`, each { name, start, end, text }, outermost only. */
function testCalls(file) {
  const found = [];
  const seen = new Map();
  const visit = (node, groups) => {
    if (ts.isCallExpression(node)) {
      const callee = calleeName(node);
      if (TESTS.has(callee)) {
        const name = uniqueName(seen, [...groups, nameOf(node, file)].join(' › '));
        found.push({ name, start: node.getStart(file), end: node.getEnd(), text: node.getText(file) });
        return;
      }
      if (GROUPS.has(callee)) groups = [...groups, nameOf(node, file)];
    }
    ts.forEachChild(node, (child) => visit(child, groups));
  };
  visit(file, []);
  return found;
}

/** The file without its test calls, blank lines and trailing blanks aside: adding a test leaves it unchanged. */
function restOf(text, calls) {
  let rest = '';
  let at = 0;
  for (const call of calls) {
    rest += text.slice(at, call.start);
    at = call.end;
  }
  rest += text.slice(at);
  const lines = rest.split('\n').map((line) => line.trimEnd());
  return lines.filter((line) => line.trim() !== '' && line.trim() !== ';').join('\n');
}

/** A test file's tests by name (their source text) and the rest; null when it does not parse. */
export function testBlocks(name, text) {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (file.parseDiagnostics.length > 0) return null;
  const calls = testCalls(file);
  return { tests: new Map(calls.map((call) => [call.name, call.text])), rest: restOf(text, calls) };
}

/** A short fingerprint of a reviewed change: both sides, so another edit gives another fingerprint. */
export function fingerprint(before, after) {
  return createHash('sha256').update(before).update('\0').update(after).digest('hex').slice(0, 16);
}
