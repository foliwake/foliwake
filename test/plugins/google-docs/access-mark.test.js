// The mark of a closed block typed as text in a document: the document is refused, since its text would be published for
// everybody. Whole documents, by both ways a document is read: a lesson of a Drive folder, and a page of its own.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { convertTab } from '../../../plugins/google-docs/dist/convert.js';
import { DocBuilder, paragraph, run } from '../google-drive-markdown/docs-helpers.js';

const MARK = '{access=club.read}';
const OPENER = `:::explanation ${MARK}`;
const SECRET = 'Secret text.';

const lesson = () =>
  new DocBuilder().title('Camera quiz').heading(2, 'The question {#question}').text('Which setting?');
const tabOf = (builder) => builder.json().tabs[0].documentTab;

const READERS = {
  'a lesson': (tab) =>
    convertDocument({
      documentId: 'doc1',
      tabId: 't.0',
      tab,
      images: new Map(),
      blocks: [],
      fallbackTitle: 'quiz',
      authoringDefault: 'blocks-v3',
    }),
  'a page': (tab) =>
    convertTab({
      documentId: 'doc1',
      tabId: 't.0',
      tab,
      images: new Map(),
      frontMatter: { id: 'quiz', path: '/quiz', title: 'Quiz', description: null, lang: null, mappingIndex: 0 },
    }),
};
const markErrors = ({ errors }) => errors.filter(({ message }) => message.includes('the mark of a closed block'));

const REFUSED = {
  'a marker line, its text and its end': (doc) => doc.text(OPENER).text(SECRET).text(':::'),
  'one paragraph with soft breaks': (doc) => doc.text(`${OPENER}\u000b${SECRET}\u000b:::`),
  'the mark in runs of their own': (doc) => doc.text(':::explanation ', run('{acc', { bold: true }), 'ess=club.read}'),
  'a mark alone, above the text': (doc) => doc.text(MARK).text(SECRET),
  'a mark at the end of the text': (doc) => doc.text(`${SECRET} ${MARK}`),
  'a mark at the end of a heading': (doc) => doc.heading(3, `Why ${MARK}`).text(SECRET),
  'a list item': (doc) => doc.bullets([`${SECRET} ${MARK}`]),
  'an inverse mark with blanks': (doc) => doc.text('::: invite { ! access = club.read }'),
  'a zero-width space and a Cyrillic letter': (doc) => doc.text(':::explanation {\u200bаccess=club.read}').text(SECRET),
  'a marker without its closing brace': (doc) => doc.text(':::explanation {access=club.read').text(SECRET),
};

for (const [name, read] of Object.entries(READERS)) {
  test(`${name}: a typed mark is an error at its paragraph`, () => {
    for (const [what, write] of Object.entries(REFUSED)) {
      const errors = markErrors(read(tabOf(write(lesson()))));
      assert.equal(errors.length, 1, what);
      assert.match(errors[0].origin.element, /^body\.content\[3\] /, what);
      assert.match(errors[0].fix, /keep the page in Markdown/);
    }
  });

  test(`${name}: braces and colons are text`, () => {
    const doc = lesson().text('The set {access, read} and the sign ::: are text.').text('access: for members');
    assert.deepEqual(markErrors(read(tabOf(doc))), []);
  });
}

test('a lesson: a mark in a monospaced font is code, which shows it', () => {
  const mono = (text) => run(text, { mono: true });
  const doc = lesson().text('Write ', mono(MARK), ' after the name.').text(mono(OPENER));
  const result = READERS['a lesson'](tabOf(doc));
  assert.deepEqual(markErrors(result), []);
  assert.match(result.markdown, /Write `\{access=club\.read\}` after/);
  assert.match(result.markdown, /^`:::explanation \{access=club\.read\}`$/m);
});

test('a lesson: a mark in the title, a quote or a table cell is an error too', () => {
  const read = READERS['a lesson'];
  const quote = paragraph([`${SECRET} ${MARK}`], 'NORMAL_TEXT', {
    paragraphStyle: { indentStart: { magnitude: 36, unit: 'PT' } },
  });
  const quoted = lesson();
  quoted.content.push(quote);
  const documents = {
    title: new DocBuilder().title(`Camera quiz ${MARK}`).text(SECRET),
    subtitle: new DocBuilder().title('Camera quiz').subtitle(OPENER).text(SECRET),
    quote: quoted,
    table: lesson().table([
      ['Question', 'Answer'],
      ['Why?', `${SECRET} ${MARK}`],
    ]),
  };
  for (const [what, doc] of Object.entries(documents)) assert.equal(markErrors(read(tabOf(doc))).length, 1, what);
});
