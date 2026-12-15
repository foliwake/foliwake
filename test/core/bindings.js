// The declarations that bind a name in a file, for the guard's conservative binding checks: a name with more
// than one declaration, in whatever scope, is never guessed at.
import ts from 'typescript';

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
export function bindingsOf(source, name) {
  const found = [];
  const visit = (node) => {
    if (boundName(node) === name) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
