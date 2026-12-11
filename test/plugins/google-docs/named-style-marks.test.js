// Bold and italic inherited from a paragraph's named style (text-marks.js): Google leaves a run's
// field unset when it equals the named style's, so a bold word inside a bold-by-style Heading 3 reads `{}` while
// its neighbours read `{ bold: false }`. Both converters (blocks-v3 convertDocument and convertTab) resolve the
// effective value; a heading bold by style is never wrapped in <strong> as a whole.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { convertTab } from '../../../plugins/google-docs/dist/convert.js';
import { inheritedMarks, rawMarks, resolveMarks } from '../../../plugins/google-docs/dist/text-marks.js';
import '../../isolate-ledger.js';

const run = (content, textStyle = {}) => ({ textRun: { content, textStyle } });
const paragraph = (style, ...runs) => ({ paragraph: { elements: runs, paragraphStyle: { namedStyleType: style } } });
const namedStyles = (heading3, normal = {}) => ({
  styles: [
    { namedStyleType: 'NORMAL_TEXT', textStyle: normal },
    { namedStyleType: 'HEADING_3', textStyle: heading3 },
  ],
});
const tabOf = (styles, ...content) => ({
  body: { content: [paragraph('TITLE', run('Урок\n')), ...content] },
  namedStyles: styles,
});

const blocks = (tab) =>
  convertDocument({
    documentId: 'doc1',
    tabId: 't.0',
    tab,
    images: new Map(),
    blocks: null,
    fallbackTitle: 'ru',
    authoringDefault: 'blocks-v3',
  }).markdown;
const plain = (tab) =>
  convertTab({ documentId: 'doc1', tabId: 't.0', tab, frontMatter: {}, images: new Map() }).markdown;

/** The heading of the 2026-11-21 copy: style bold, neighbours explicitly not bold, the middle word inherited. */
const prompt = (middle = {}) =>
  paragraph(
    'HEADING_3',
    run('Сажать ', { bold: false }),
    run('слева и справа', middle),
    run(', но не в центре.\n', { bold: false }),
  );

describe('google-docs: bold and italic from the named style', () => {
  for (const [name, convert] of [
    ['blocks-v3', blocks],
    ['plain', plain],
  ]) {
    test(`${name}: an inherited bold word in a bold-by-style heading is <strong>; explicit bold reads the same`, () => {
      const inherited = convert(tabOf(namedStyles({ bold: true }), prompt()));
      assert.match(inherited, /\n### Сажать \*\*слева и справа\*\*\\?, но не в центре\\?\.\n/);
      assert.equal(convert(tabOf(namedStyles({ bold: true }), prompt({ bold: true }))), inherited);
    });

    test(`${name}: a heading bold by style as a whole has no <strong>`, () => {
      const whole = paragraph('HEADING_3', run('Весь '), run('заголовок\n', { bold: true }));
      assert.match(convert(tabOf(namedStyles({ bold: true }), whole)), /\n### Весь заголовок\n/);
    });

    test(`${name}: a normal paragraph whose style is not bold: only an explicit bold is bold`, () => {
      const text = paragraph('NORMAL_TEXT', run('Обычный '), run('жирный', { bold: true }), run(' текст.\n'));
      assert.match(
        convert(tabOf(namedStyles({ bold: true }, { italic: false }), text)),
        /\nОбычный \*\*жирный\*\* текст\\?\.\n/,
      );
    });
  }

  test('NORMAL_TEXT is the base of every style; a run field wins over both', () => {
    const styles = { namedStyles: namedStyles({}, { italic: true }) };
    assert.deepEqual(inheritedMarks(styles, { paragraphStyle: { namedStyleType: 'HEADING_3' } }), {
      bold: false,
      italic: true,
    });
    const raws = [rawMarks({ italic: false }, 'a'), rawMarks({}, 'b')];
    assert.deepEqual(resolveMarks(raws, { bold: false, italic: true }), [
      { bold: false, italic: false },
      { bold: false, italic: true },
    ]);
  });

  test('no namedStyles (an older answer or a fixture): read as before, only explicit marks', () => {
    const tab = tabOf(undefined, prompt({ bold: true }));
    assert.match(blocks(tab), /\n### Сажать \*\*слева и справа\*\*\\?, но не в центре\\?\.\n/);
  });
});
