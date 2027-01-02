// The mark of a closed block typed in a document. The connector writes the words of a document with backslashes, so the
// engine reads such a page by its texts (src/content/written-text.ts) and refuses every mark. Whole documents, by both
// ways a document is read: a lesson of a Drive folder, and a page of its own.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { convertTab } from '../../../plugins/google-docs/dist/convert.js';
import { compileViewPage } from '../../../dist/core/authors/compile.js';
import { CLUB_PACK, READERS as CLUB, compiled } from '../../content/closed-blocks-pack.js';
import { DocBuilder, paragraph, run } from '../google-drive-markdown/docs-helpers.js';

const MARK = '{access=club.read}';
const OPENER = `:::explanation ${MARK}`;
const SECRET = 'Secret text.';

const lesson = () => new DocBuilder().title('Camera quiz').heading(2, 'The question {#question}').text('Which one?');
const mono = (text) => run(text, { mono: true });
const opened = (line) => (doc) => doc.text(line).text(SECRET).text(':::');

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

/** The codes about marks of the page that a document becomes, and its body. */
async function pageOf(read, doc, options) {
  const { markdown, errors } = read(doc.json().tabs[0].documentTab);
  assert.deepEqual(errors, []);
  // The page of `compiled` has a front matter and a title of its own.
  const body = markdown.replace(/^---\n[^]*?\n---\n/, '').replace('# Camera quiz\n', '');
  const page = await compiled(body, { ofDocument: true, ...options });
  const codes = page.diagnostics.map(({ code }) => code).filter((code) => code.startsWith('ACCESS_'));
  return { body: page.body, codes: [...new Set(codes)] };
}

const REFUSED = {
  'an opening line': opened(OPENER),
  'a letter missing': opened(':::explanation {acces=club.read}'),
  'another letter missing': opened(':::explanation {acess=club.read}'),
  'no braces': opened(':::explanation access=club.read'),
  'a colon': opened(':::explanation (access: club.read)'),
  'the right alone': opened(':::explanation {club.read}'),
  'other brackets': opened(':::explanation [access=club.read]'),
  'without its closing brace': opened(':::explanation {access=club.read'),
  'wide colons': opened(`：：：explanation ${MARK}`),
  'behind a bullet sign': opened(`• ${OPENER}`),
  'a word behind it': opened(`${OPENER} wide`),
  'a bullet sign and a word': opened(`• ${OPENER} wide`),
  'a Greek letter': opened(':::explanation {αccess=club.read}'),
  'a zero-width space and a Cyrillic letter': opened(':::explanation {\u200bаccess=club.read}'),
  'mathematical letters': opened(':::explanation {𝖺𝖼𝖼𝖾𝗌𝗌=club.read}'),
  'another brace': opened(':::explanation ❴access=club.read❵'),
  'a dash': opened(':::explanation {access–club.read}'),
  'a tab': opened(`:::explanation\t${MARK}`),
  'an inverse mark with blanks': opened('::: invite { ! access = club.read }'),
  'one paragraph with soft breaks': (doc) => doc.text(`${OPENER}\u000b${SECRET}\u000b:::`),
  'a soft break in the mark': (doc) => doc.text(':::explanation {access=\u000bclub.read}').text(SECRET),
  'a bold part': (doc) => doc.text(':::explanation {ac', run('ce', { bold: true }), 'ss=club.read}').text(SECRET),
  'a link on it': (doc) => doc.text(':::explanation ', run(MARK, { link: '/p' })).text(SECRET),
  'two paragraphs': (doc) => doc.text(':::explanation').text(MARK).text(SECRET).text(':::'),
  'the text behind it': (doc) => doc.text(`${MARK} ${SECRET}`),
  'in the middle': (doc) => doc.text(`Answer ${MARK}: ${SECRET}`),
  'at the end': (doc) => doc.text(`${SECRET} ${MARK}`),
  'a full stop behind it': (doc) => doc.text(`${SECRET} ${MARK}.`),
  'in quotation marks': (doc) => doc.text(`“${MARK}”`).text(SECRET),
  'on a heading': (doc) => doc.heading(3, `${MARK} Why`).text(SECRET),
  'at the end of a heading': (doc) => doc.heading(3, `Why ${MARK}`).text(SECRET),
  'on a list item': (doc) => doc.bullets([`${MARK} ${SECRET}`]),
  'at the end of a list item': (doc) => doc.bullets([`${SECRET} ${MARK}`]),
  'in a monospaced font': (doc) => doc.text(mono(OPENER)).text(SECRET).text(mono(':::')),
  'partly in a monospaced font': (doc) => doc.text(':::explanation ', mono(MARK)).text(SECRET).text(':::'),
};

for (const [name, read] of Object.entries(READERS)) {
  test(`${name}: a typed mark stops the page`, async () => {
    for (const [what, write] of Object.entries(REFUSED)) {
      assert.deepEqual(await pageOf(read, write(lesson())), { body: null, codes: ['ACCESS_UNSUPPORTED'] }, what);
    }
  });

  test(`${name}: braces and colons are text; without \`readers\` a mark is refused on an opening line only`, async () => {
    const harmless = lesson().text('The set {access, read} and the sign ::: are text.').text('access: for members');
    const { body, codes } = await pageOf(read, harmless);
    assert.deepEqual([body === null, codes], [false, []]);
    const inText = await pageOf(read, lesson().text(`${SECRET} { access: x }`), { readers: null });
    assert.deepEqual([inText.body === null, inText.codes], [false, []]);
    const onOpener = await pageOf(read, lesson().text(OPENER), { readers: null });
    assert.deepEqual(onOpener, { body: null, codes: ['ACCESS_UNSUPPORTED'] });
  });
}

test('a lesson: a mark in the title, a quote or a table cell stops it too', async () => {
  const quoted = lesson();
  const indent = { paragraphStyle: { indentStart: { magnitude: 36, unit: 'PT' } } };
  quoted.content.push(paragraph([`${SECRET} ${MARK}`], 'NORMAL_TEXT', indent));
  const rows = [
    ['Question', 'Answer'],
    ['Why?', `${SECRET} ${MARK}`],
  ];
  const documents = {
    title: new DocBuilder().title(`Camera quiz ${MARK}`).text(SECRET),
    quote: quoted,
    table: lesson().table(rows),
  };
  for (const [what, doc] of Object.entries(documents)) {
    const { body, codes } = await pageOf(READERS['a lesson'], doc);
    assert.deepEqual([body, codes], [null, ['ACCESS_UNSUPPORTED']], what);
  }
});

test("an author's view of a document tells the mark too; the same words of a file are read as Markdown", async () => {
  const artifact = { templates: null, authoring: 'blocks-v3', readers: CLUB };
  const request = {
    source: { id: 'docs' },
    document: 'quiz.md',
    markdown: '---\npath: /quiz\ntitle: Quiz\n---\n\n# Quiz\n\nAnswer \\{access\\=club\\.read\\}\n',
    pageId: 'quiz',
    images: [],
    code: { id: 'code', pack: CLUB_PACK, artifact },
    imageUrl: (handle) => handle,
  };
  const ofDocument = await compileViewPage({ ...request, locations: { kind: 'ranges', ranges: [] } });
  assert.deepEqual([ofDocument.body, ofDocument.diagnostics[0].code], [null, 'ACCESS_UNSUPPORTED']);
  const ofFile = await compileViewPage({ ...request, locations: { kind: 'identity', file: 'quiz.md' } });
  assert.deepEqual(ofFile.diagnostics, []);
});
