// Finds in the source of the dashboard what shows another document in the page: an <iframe>, <object> or <embed>, as an
// element or named in a text that a script can make one of. The syntax tree tells an element from a type: the `<object`
// of `WeakMap<object, …>` is none.
import ts from 'typescript';

const NAMES = 'iframe|object|embed';
const NAME = new RegExp(`^(?:${NAMES})$`, 'i');
const TAG_IN_TEXT = new RegExp(`<(?:${NAMES})\\b`, 'i');

const isElement = (node) => ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);

const isText = (node) =>
  ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);

/** The name alone: `object` is also what `typeof` says, so it counts only where something is made of it. */
function namesFrame({ text, parent }) {
  if (!NAME.test(text)) return false;
  return (
    text.toLowerCase() !== 'object' ||
    (ts.isCallExpression(parent) && /createElement/.test(parent.expression.getText()))
  );
}

function isFrame(node) {
  if (isElement(node)) return NAME.test(node.tagName.getText());
  return isText(node) && (TAG_IN_TEXT.test(node.text) || namesFrame(node));
}

/** Whether the source text of a `.ts` or `.tsx` file has one. */
export function hasFrame(source, file = 'source.tsx') {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const visit = (node) => isFrame(node) || (ts.forEachChild(node, visit) ?? false);
  return visit(tree);
}
