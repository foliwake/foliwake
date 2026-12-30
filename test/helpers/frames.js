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

const isMaking = (node) => ts.isCallExpression(node) && /createElement/.test(node.expression.getText());

/** Whether the text is anywhere in what `createElement` makes an element of. */
function isMadeOf(text) {
  for (let node = text; node.parent; node = node.parent) {
    if (isMaking(node.parent)) return node !== node.parent.expression;
  }
  return false;
}

const isOfTypeof = ({ parent }) =>
  ts.isBinaryExpression(parent) && [parent.left, parent.right].some((side) => ts.isTypeOfExpression(side));

/** The name alone: `object` is also what `typeof` says, so it counts only where something is made of it. */
function namesFrame(node) {
  if (!NAME.test(node.text)) return false;
  return node.text.toLowerCase() !== 'object' || (isMadeOf(node) && !isOfTypeof(node));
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
