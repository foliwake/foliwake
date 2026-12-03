// Measures the shape of the source code for test/core/boundary.test.js: which files are
// guarded, how many lines each has and how long its longest function is.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Generated or vendored code is not held to the shape rules.
const SKIPPED = [/\.d\.ts$/, /(^|\/)dist\//, /(^|\/)core-contract\//, /^src\/vendor\//];

/** Every guarded source file, relative to the repository root, with `/` separators. */
export async function guardedFiles() {
  const packages = (await readdir(path.join(ROOT, 'packages'), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}/src`);
  const files = [];
  for (const root of ['src', 'admin-ui/src', ...packages]) files.push(...(await sourcesUnder(root)));
  return files.filter((file) => !SKIPPED.some((pattern) => pattern.test(file))).sort();
}

async function sourcesUnder(root) {
  let entries;
  try {
    entries = await readdir(path.join(ROOT, root), { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
}

/** The lines of a file, as `wc -l` counts them. */
export function lineCount(text) {
  return text.split('\n').length - 1;
}

/** A function in a `.tsx` file whose name starts with a capital letter is a React component. */
function isComponent(node, file) {
  if (!file.endsWith('.tsx')) return false;
  const name = nameOf(node);
  return name !== null && /^[A-Z]/.test(name);
}

function nameOf(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return null;
}

// Declarations, methods, accessors, constructors, function expressions and arrows with a body.
function isMeasured(node) {
  if (ts.isArrowFunction(node)) return ts.isBlock(node.body);
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/**
 * The longest function and the longest component of a file, in lines from the first
 * line of the declaration to its last. A function nested in another counts for both.
 */
export function longestFunctions(file, text) {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const longest = { function: 0, component: 0 };
  const visit = (node) => {
    if (isMeasured(node) && node.body) {
      const first = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      const last = source.getLineAndCharacterOfPosition(node.getEnd()).line;
      const key = isComponent(node, file) ? 'component' : 'function';
      longest[key] = Math.max(longest[key], last - first + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return longest;
}

/** Lines and longest functions of every guarded file. */
export async function measure() {
  const shapes = new Map();
  for (const file of await guardedFiles()) {
    const text = await readFile(path.join(ROOT, file), 'utf8');
    shapes.set(file, { lines: lineCount(text), ...longestFunctions(file, text) });
  }
  return shapes;
}
