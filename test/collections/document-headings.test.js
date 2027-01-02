// A heading of a private section that Markdown does not read as one: its text would be in the public field above it. So
// a document with such a line is refused, whatever the mistake is.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { collectDocumentRows } from '../../dist/collections/document-records.js';
import { placesConfig, PLACE_MODEL } from './document-records.js';

const SECRET = 'Only for the editors.';
const STYLES = [undefined, 'atx'];

/** The rows of one document with a public section `Name` and, below it, the lines `heading` and a private text. */
function rowsOf(lines, { title = 'Staff', headingStyle, ignoreHeadings } = {}) {
  const config = placesConfig();
  Object.assign(config.from.documents, {
    languages: ['en'],
    sections: { name: { en: 'Name' }, notes: { en: title } },
    ...(headingStyle ? { headingStyle } : {}),
    ...(ignoreHeadings ? { ignoreHeadings: { en: ignoreHeadings } } : {}),
  });
  const model = parseModel('event', JSON.stringify(PLACE_MODEL));
  const site = checkCollectionSite([model], [parseCollection('events', JSON.stringify(config))]);
  const input = [{ path: 'stone-bridge/en.md', markdown: `# Name\n\n${lines}\n` }];
  return collectDocumentRows(input, model, site.collections.get('events'), null);
}

/** Why a document is refused; null: it is read. */
function refusalOf(lines, options) {
  try {
    rowsOf(lines, options);
    return null;
  } catch (error) {
    assert.equal(error.code, 'INPUT_INVALID', error.stack);
    return error.message;
  }
}

const below = (heading, text = SECRET) => `Stone Bridge\n\n${heading}\n\n${text}`;
const F = '```';

const LOST = {
  'no space': '#Staff',
  bold: '**Staff**',
  'bold with a colon': '**Staff:**',
  'the word alone': 'Staff',
  'in a quote': '> # Staff',
  'in a list': '- # Staff',
  'in a numbered list': '1. # Staff',
  'a list item': '* Staff',
  'a backslash': '\\# Staff',
  'seven signs': '####### Staff',
  'a wide sign': '＃ Staff',
  'the sign № of another keyboard': '№ Staff',
  'a hard space': '#\u00a0Staff',
  indented: '    # Staff',
  'a tab': '\t# Staff',
  'a fence that stays open': `${F}\ncode\n\n# Staff`,
  'a fence that is closed later': `${F}\ncode\n\n# Staff\n\n${F}`,
  'a comment that stays open': '<!-- a note\n\n# Staff',
  'an element above it': '<div>\n# Staff',
  'an HTML heading': '<h1>Staff</h1>',
  'an HTML heading over lines': '<h1>\nStaff\n</h1>',
  'a link': '[# Staff](/staff)',
  'a table': '| Staff |\n|---|',
  'other letters': '**Ѕtаff**',
  'a zero-width character': '**St\u200baff**',
  'a reference': '&#35;Staff',
  'an anchor': '#Staff {#staff}',
  'over two lines': '**Sta\nff**',
};

test('a line that says the title of a section and is no heading is refused with its line', () => {
  for (const headingStyle of STYLES) {
    for (const [name, heading] of Object.entries(LOST)) {
      const message = refusalOf(below(heading), { headingStyle });
      assert.match(
        message ?? 'not refused',
        /^stone-bridge\/en\.md:\d+: this line reads like the heading `# Staff`/,
        name,
      );
      assert.match(message, /Write `# Staff` on a line of its own/, name);
      const line = Number(/:(\d+):/.exec(message)[1]);
      assert.match(below(heading).split('\n')[line - 3], /S|Ѕ/, `${name}: line ${line}`);
      assert.doesNotMatch(message, /editors|Bridge/);
    }
  }
  const underlined = below('Staff\n=====');
  assert.match(refusalOf(underlined, { headingStyle: 'atx' }), /^stone-bridge\/en\.md:5: this line reads like/);
  assert.equal(rowsOf(underlined)[0].fields.notes.en, SECRET);
});

test('an unknown heading says which one it seems to mean; an open fence or comment is refused by itself', () => {
  assert.match(refusalOf(below('# Staf')), /:5: heading does not match a configured field; write it as `# Staff`$/);
  assert.match(refusalOf(below('# Weather')), /:5: heading does not match a configured field$/);
  for (const [heading, line] of Object.entries({ '> # Staf': 5, '- # Stafff': 5, '####### Satff': 5 })) {
    assert.match(refusalOf(below(heading)), new RegExp(`:${line}: this line reads like the heading`), heading);
  }
  assert.match(refusalOf(below('#Weather')), /:5: a `#` directly before a word makes no heading/);
  assert.match(refusalOf(below(`${F}js\nx()`)), /:5: this code fence is never closed/);
  assert.match(refusalOf(below('~~~\nx()\n```')), /:5: this code fence is never closed/);
  assert.match(refusalOf(below('<!-- a note')), /:5: this comment is never closed/);
});

test('the headings that are ignored have the same rule, and a depth is told', () => {
  const ignoreHeadings = [{ heading: 'Sources', depth: 2, allowContent: true }];
  assert.match(refusalOf(below('##Sources'), { ignoreHeadings }), /reads like the heading `## Sources`/);
  assert.equal(rowsOf(below('## Sources'), { ignoreHeadings })[0].fields.name.en, 'Stone Bridge');
});

test('ordinary texts are read as they are', () => {
  const texts = [
    'The staff of the bridge. Ask the Staff for help.',
    'Staff: two keepers.',
    '**Staff** is a word here.',
    'Staffa',
    'Stuff',
    '- staff room\n- bridge',
    `${F}sh\n#!/bin/sh\n#include\n# a comment\n${F}`,
    '    #define X',
    'Number #1, \\#tag and issue #Staff here.',
    '\\#Weather',
    '#1 in the country',
    '> # Another title',
    '<!-- a note -->\n\nText <!-- here --> and there.',
    '![Staff](staff.png)',
    '~~~\nx\n~~~~',
    `- a\n\n  ${F}\n  x\n  ${F}`,
    `> ${F}\n> x\n> ${F}`,
  ];
  for (const headingStyle of STYLES) {
    for (const text of texts) {
      assert.equal(refusalOf(`${text}\n\n# Staff\n\n${SECRET}`, { headingStyle }), null, text);
      assert.equal(rowsOf(`${text}\n\n# Staff\n\n${SECRET}`, { headingStyle })[0].fields.name.en, text.trim());
    }
  }
});

const INSERTED = [
  ...[' ', '\t', '\u00a0', '\u200b', '\n', '\r', '\r\n', '\u2028'],
  ...['\\', '!', '*', '_', '`', '"', '#', '<', '>', '/', '-', '.', ':', '{', '[', '|', '~', '=', '1', 'x', 'я'],
];
/** What stands beside these signs on a keyboard, or on their key in another layout. */
const NEIGHBOURS = { '#': '234@$"№＃', ' ': '\u00a0\tbn', '=': '-+0', S: 'sadwzxSЫ', a: 'qsz', f: 'dgrtcv' };

/** Every text that one mistake makes of `heading`. */
function mistakesIn(heading) {
  const all = new Set();
  for (let at = 0; at <= heading.length; at += 1) {
    const [before, sign, after] = [heading.slice(0, at), heading[at] ?? '', heading.slice(at + 1)];
    for (const each of INSERTED) all.add(before + each + sign + after);
    if (sign === '') continue;
    for (const each of [...(NEIGHBOURS[sign] ?? ''), sign.toUpperCase(), sign.toLowerCase(), sign + sign, '']) {
      all.add(before + each + after);
    }
    all.add(before + after.slice(0, 1) + sign + after.slice(1));
  }
  all.delete(heading);
  return [...all];
}

const HEADINGS = [
  ['Staff', '# Staff'],
  ['Staff', 'Staff\n====='],
  ['Staff notes', '# Staff notes'],
  ['Staff notes', 'Staff notes\n==='],
  ['Разбор', '# Разбор'],
  ['განმარტება', '# განმარტება'],
  ['№ 1', '# № 1'],
];
/** How the private text follows its heading, and what stands before it. */
const PLACES = [(heading) => below(heading), (heading) => `Stone Bridge\n${heading}\n${SECRET}`];

test('no mistake in the heading of a private section puts its text into a public field', () => {
  let count = 0;
  const open = [];
  for (const headingStyle of STYLES) {
    for (const [title, heading] of HEADINGS) {
      for (const mistake of mistakesIn(heading)) {
        for (const place of PLACES) {
          count += 1;
          const options = { title, headingStyle };
          if (refusalOf(place(mistake), options) !== null) continue;
          const { name } = rowsOf(place(mistake), options)[0].fields;
          if (JSON.stringify(name).includes(SECRET)) open.push([headingStyle, mistake]);
        }
      }
    }
  }
  assert.deepEqual(open, []);

  assert.ok(count > 9000, `${count} documents`);
});
