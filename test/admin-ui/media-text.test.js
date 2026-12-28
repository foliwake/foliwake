// What Media shows of a file of text (admin-ui/src/screens/media/viewers/text): letters of UTF-8 only and never half of
// one, JSON with its lines and nothing else changed, the first rows of a table, and how much of the file that is.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { decodeText } = await importSource('screens/media/viewers/text/decode.ts');
const { indentJson } = await importSource('screens/media/viewers/text/json.ts');
const { readTable } = await importSource('screens/media/viewers/text/table.ts');
const { TEXT_READ_BYTES, readContents } = await importSource('screens/media/viewers/text/contents.ts');

const utf8 = (text) => new TextEncoder().encode(text);

/** What is shown of a file with this text. */
function contentsOf(text, type = 'txt') {
  const file = typeof text === 'string' ? utf8(text) : text;
  return readContents({ bytes: file.subarray(0, TEXT_READ_BYTES), size: file.length, type });
}

describe('letters', () => {
  const WORDS = 'გამარჯობა Բարեւ Привет 🚲';

  test('a cut at any byte shows whole letters only', () => {
    const bytes = utf8(WORDS);
    for (let end = 0; end <= bytes.length; end += 1) {
      const shown = decodeText(bytes.subarray(0, end), true);
      assert.ok(WORDS.startsWith(shown), `${end}: ${shown}`);
      assert.ok(utf8(shown).length > end - 4, `${end}: at most one letter is left out`);
    }
    assert.equal(decodeText(bytes, false), WORDS);
  });

  test('a file that ends inside a letter is no whole text', () => {
    assert.equal(decodeText(utf8('Привет').subarray(0, 11), false), null);
  });

  test('other encodings and files of programs are said, not guessed', () => {
    const cp1251 = Uint8Array.of(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2);
    const utf16 = Uint8Array.of(0xff, 0xfe, 0x41, 0x00);
    for (const bytes of [cp1251, utf16, utf8('a\0b')]) {
      assert.throws(() => contentsOf(bytes), { name: 'NotShown', message: /not text in UTF-8/ });
    }
  });

  test('a byte order mark is no letter', () => {
    assert.equal(decodeText(Uint8Array.of(0xef, 0xbb, 0xbf, 0x41), false), 'A');
  });
});

describe('JSON', () => {
  test('a line for every value', () => {
    const lines = [
      '{',
      '  "a": [',
      '    1,',
      '    {',
      '      "b": null',
      '    }',
      '  ],',
      '  "c": {},',
      '  "d": []',
      '}',
    ];
    assert.equal(indentJson('{"a":[1,{"b":null}],"c":{ },"d":[]}'), lines.join('\n'));
    assert.equal(indentJson(' "one" '), '"one"');
  });

  test('numbers, doubled names and signs in strings stay as the file has them', () => {
    const text = String.raw`{"id":12345678901234567890,"x":1.0,"x":1e400,"s":"a\"{[,:]}\\"}`;
    const shown = indentJson(text);
    for (const part of ['12345678901234567890', '"x": 1.0,', '"x": 1e400', String.raw`"a\"{[,:]}\\"`]) {
      assert.ok(shown.includes(part), part);
    }
    assert.deepEqual(JSON.parse(shown), JSON.parse(text));
  });

  test('what is no JSON, or too deep, is shown as it is', () => {
    assert.match(contentsOf('{"a":', 'json').about, /no valid JSON/);
    assert.equal(contentsOf('{"a":', 'json').text, '{"a":');
    const deep = '['.repeat(20_000) + ']'.repeat(20_000);
    assert.equal(indentJson(deep), null);
  });

  test('one long line that is cut is shown as it is', () => {
    const text = JSON.stringify(Array.from({ length: 40_000 }, (_, i) => i));
    const shown = contentsOf(text, 'json');
    assert.equal(shown.text, text.slice(0, TEXT_READ_BYTES));
    assert.equal(shown.about, 'The first 64 KB of 229 KB');
  });
});

describe('CSV', () => {
  const tableOf = (text, isCut = false) => readTable({ text, isCut });

  test('quotes, separators and line breaks in quotes', () => {
    const { head, rows, total } = tableOf('name,said\r\n"Nino, B.","one\ntwo ""three"""\r\n,\r\n');
    assert.deepEqual(head, ['name', 'said']);
    assert.deepEqual(rows, [
      ['Nino, B.', 'one\ntwo "three"'],
      ['', ''],
    ]);
    assert.equal(total, 2);
  });

  for (const [name, sign] of [
    ['semicolons', ';'],
    ['tabs', '\t'],
  ]) {
    test(`separated by ${name}`, () => {
      const { head, rows } = tableOf([`"a,b"${sign}c`, `1,5${sign}2`].join('\n'));
      assert.deepEqual(
        [head, ...rows],
        [
          ['a,b', 'c'],
          ['1,5', '2'],
        ],
      );
    });
  }

  test('a row that was cut is left out, also one cut in its quotes', () => {
    assert.deepEqual(tableOf('a,b\n1,2\n3,', true).rows, [['1', '2']]);
    assert.deepEqual(tableOf('a,b\n1,2\n3,"4\n5', true).rows, [['1', '2']]);
    assert.equal(tableOf('a,b\n1,2\n3,', true).total, null);
    assert.deepEqual(tableOf('a,b\n1,2\n3,').rows, [
      ['1', '2'],
      ['3', ''],
    ]);
  });

  test('rows of other lengths and empty lines', () => {
    const { head, rows, columns } = tableOf('a,b\n\n1\n1,2,3\n');
    assert.equal(columns, 3);
    assert.deepEqual(head, ['a', 'b', '']);
    assert.deepEqual(rows, [
      ['1', '', ''],
      ['1', '2', '3'],
    ]);
  });

  test('an empty value in quotes is a row, and an empty line is none', () => {
    assert.deepEqual(tableOf('a\n""\n\nb\n""').rows, [[''], ['b'], ['']]);
    assert.deepEqual(tableOf('\n\na,b\n1,2\n').head, ['a', 'b']);
  });

  test('more columns than the parser takes are said, not taken for one', () => {
    const wide = Array.from({ length: 257 }, (_, i) => `c${i}`);
    for (const sign of [',', ';', '\t']) {
      const { problem } = tableOf(`${wide.join(sign)}\n`);
      assert.match(problem, /more than 256 fields/);
    }
  });

  test('columns of rows that are not shown are counted', () => {
    const rows = ['a,b', ...Array.from({ length: 60 }, () => '1,2'), '1,2,3'];
    const { columns, head } = tableOf(rows.join('\n'));
    assert.deepEqual([columns, head], [3, ['a', 'b', '']]);
  });

  test('it says how many rows and columns there are', () => {
    const wide = Array.from({ length: 60 }, (_, i) => `c${i}`).join(',');
    const file = (rows, line = '1,2') => ['a,b', ...Array.from({ length: rows }, () => line)].join('\n');
    assert.equal(contentsOf(file(1), 'csv').about, '1 row · 2 columns');
    assert.equal(contentsOf(file(1234), 'csv').about, 'The first 50 of 1,234 rows · 2 columns');
    assert.equal(contentsOf(wide, 'csv').about, '0 rows · the first 50 of 60 columns');
    assert.equal(
      contentsOf(file(30_000), 'csv').about,
      'The first 50 rows, from the first 64 KB of 120 KB · 2 columns',
    );
    assert.equal(contentsOf(file(1234), 'csv').table.rows.length, 50);
  });

  test('what the parser refuses is shown as text, with the reason', () => {
    const { as, text, about } = contentsOf('a,b\n1,2"3\n', 'csv');
    assert.equal(as, 'text');
    assert.equal(text, 'a,b\n1,2"3\n');
    assert.match(about, /as text and not as a table: CSV record 2: a quote inside an unquoted field/);
    assert.equal(contentsOf(`"${'long '.repeat(20_000)}"`, 'csv').as, 'text', 'no whole row in what was read');
  });
});

test('an empty file, and one of any other type', () => {
  assert.match(contentsOf('').about, /no letters in it/);
  const page = '<script>alert(1)</script>';
  assert.deepEqual(contentsOf(page, 'html'), { as: 'text', text: page, about: 'The whole file' });
});
