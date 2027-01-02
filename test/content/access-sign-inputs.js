// What authors may write when they mean to close a block, and harmless texts that look a little like it: the inputs of
// test/content/access-signs.test.js. Each is the body of a page.
export const MARK = '{access=club.read}';
export const OPENER = `:::explanation ${MARK}`;
export const SECRET = 'Secret text.';
const INVALID = 'ACCESS_MARK_INVALID';
const UNREAD = 'ACCESS_MARK_UNREAD';
const F = '```';

export const block = (opener, closer = ':::') => `${opener}\n\n${SECRET}\n\n${closer}`;
/** The block with the same signs before (and after) both of its marker lines. */
const around = (before, after = '') => block(`${before}${OPENER}${after}`, `${before}:::${after}`);
/** The text under a heading with a mark. */
const under = (mark) => `## ${mark}\n\n${SECRET}`;
const GOOD = `${OPENER}\n\nFine.\n\n:::\n\n`;
/** A code fence that its author forgot to close, the block, and what comes later on the page. */
const forgotten = (later, fence = `${F}js\nx()`) => `${fence}\n\n${block(OPENER)}\n\n${later}\n`;

const all = (code, bodies) => Object.fromEntries(Object.entries(bodies).map(([name, body]) => [name, [code, body]]));
/** One input for each of `signs`, named by it. */
const each = (code, signs, write) => Object.fromEntries(signs.map((sign) => [sign, [code, write(sign)]]));

/** Pairs of letters that look like `a` and `c`. */
const LETTERS = {
  coptic: ['ⲁ', 'ⲥ'],
  cedilla: ['ą', 'ç'],
  stroke: ['ⱥ', 'ȼ'],
  greek: ['α', 'ς'],
  descender: ['а', 'ҫ'],
  'small capitals': ['ᴀ', 'ᴄ'],
  'full width': ['ａ', 'ｃ'],
  mathematical: ['𝖺', '𝖼'],
  circled: ['ⓐ', 'ⓒ'],
  squared: ['🄰', '🄲'],
  tags: ['a\u{e0061}', 'c\u{e0063}'],
  enclosed: ['a\u20dd', 'c\u20dd'],
  'with an Arabic mark': ['a\u0650', 'c\u0650'],
  'with a filler': ['a\u3164', 'c\u3164'],
};
const inLetters = ([a, c]) => under(`{${a}${c}cess=${c}lub.read}`);
const letters = (code, pairs) =>
  Object.fromEntries(Object.entries(pairs).map(([name, pair]) => [name, [code, inLetters(pair)]]));

/** By group: each source with the code that refuses it. */
export const REFUSED = {
  'a fence that is not closed, above the block': all(UNREAD, {
    backticks: `${F}js\nx()\n\n${block(OPENER)}`,
    tildes: `~~~\nx()\n\n${block(OPENER)}`,
    'closed with the other sign': `${F}\nx()\n~~~\n\n${block(OPENER)}`,
    'closed too short': `${F}\`\nx()\n${F}\n\n${block(OPENER)}`,
    'closed with a word behind it': `${F}js\nx()\n${F} js\n\n${block(OPENER)}`,
    'beside a block that is closed well': `${GOOD}${F}js\nx()\n\n${block(OPENER)}`,
    'with an indented line for its end': forgotten(`    ${F}`, `${F}\nx()`),
    'in a list item': `- a\n\n  ${F}js\n  x()\n\n  ${OPENER}\n\n  ${SECRET}\n\n  :::\n\n  - ${F}js\n    y()\n  ${F}`,
  }),
  'a forgotten fence that a later one closes': all(UNREAD, {
    'an ordinary fence': forgotten(`${F}js\ny()\n${F}`),
    'one without a language': forgotten(`${F}\ny()\n${F}`, `${F}\nx()`),
    'neither is closed': forgotten(`${F}\ny()`, `${F}\nx()`),
    'a closing line alone': forgotten(F),
    'a longer fence': forgotten(`${F}\`md\ny\n${F}\``),
    'on a bullet': forgotten(`- ${F}js\n  y()\n  ${F}`),
    'on a bullet, without a language': forgotten(`* ${F}\n  y()\n  ${F}`, `${F}\nx()`),
    'on two bullets': forgotten(`- ${F}js\n  y()\n  ${F}\n- ${F}js\n  z()\n  ${F}`),
    'on a number': forgotten(`1. ${F}js\n   y()\n   ${F}`),
    'on a task': forgotten(`- [ ] ${F}js\n  y()\n  ${F}`),
    'behind a tab': forgotten(`-\t${F}js\n\ty()\n  ${F}`),
    'below a list item': forgotten(`- a\n\n  ${F}js\n  y()\n  ${F}`),
    'far below a number': forgotten(`1.  a\n\n    ${F}js\n    y()\n    ${F}`),
    'in a quote': forgotten(`> ${F}js\n> y()\n> ${F}`),
    'in a quote, closed outside': forgotten(`> ${F}js\n> y()\n${F}`),
    'on a bullet in a quote': forgotten(`> - ${F}js\n>   y()\n\n${F}`),
    'behind words': forgotten(`Example: ${F}js\ny()\n${F}`),
    'behind bold words': forgotten(`**Example** ${F}\ny()\n${F}`),
    'behind HTML': forgotten(`<b>a</b> ${F}js\ny()\n${F}`),
    'behind a no-break space': forgotten(`\u00a0${F}js\ny()\n${F}`),
    'behind a zero-width space': forgotten(`\u200b${F}js\ny()\n${F}`),
    'with backticks in its info': forgotten(`${F}js title=\`a\`\ny()\n${F}`),
    'both ends on the last line of code': forgotten(`${F}\ny() ${F}`, `${F}\nx() ${F}`),
    'an end on the last line of code, then a bullet': forgotten(`- ${F}js\n  y()\n  ${F}`, `${F}js\nx() ${F}`),
    'tildes on a bullet': forgotten('- ~~~\n  y\n  ~~~', '~~~\nx()'),
    'tildes with an info': forgotten('~~~ a`b\ny\n~~~', '~~~\nx()'),
  }),
  'a mark in code that is closed': all(UNREAD, {
    'the whole block': `${F}\n${block(OPENER)}\n${F}`,
    'its first and its last line': `${F}\n${OPENER}\n${F}\n\n${SECRET}\n\n${F}\n:::\n${F}`,
    'in a block that stays open': `:::explanation\n\n${F}\n${MARK}\n${F}\n\n${SECRET}\n\n:::`,
    'in a list': `- item\n\n  ${F}\n  ${OPENER}\n  ${F}`,
    'in a quote': `> ${F}\n> ${OPENER}\n> ${F}`,
    'behind a backslash': `${F}\n\\${MARK}\n${F}`,
    'on the line of the fence': `${F}js ${MARK}\n${SECRET}\n${F}`,
    'inline code': `Write \`${MARK}\` behind the name.`,
    'inline code over lines': `\`a\n${OPENER}\n${SECRET}\n\``,
    'inline code on a line of its own': `\`${OPENER}\`\n\n${SECRET}\n\n\`:::\``,
    'inline code under the opening line': block(`:::explanation\n\n\`${MARK}\``),
    'inline code of a stray tick, bullet signs': `The \` key\n• ${OPENER}\n${SECRET} \`\n\n${SECRET}\n\n• :::`,
    'inline code of a stray tick, bold': `Press \` or **${OPENER}** then \`.\n\n${SECRET}\n\n**:::**`,
    'inline code of two ticks': `\`\` a\n**${OPENER}**\n\`\`\n\n${SECRET}\n\n**:::**`,
    'inline code of ticks around': `Use \` and ${MARK} ${SECRET} and \` here`,
    'a table cell': `| \`${MARK}\` |\n|---|\n| ${SECRET} |`,
  }),
  'indented marker lines are code, the text between them is not': all(UNREAD, {
    tab: around('\t'),
    'four spaces': around('    '),
    'in a list': `- item\n\n      ${OPENER}\n\n${SECRET}\n\n      :::`,
    'in a quote': around('>     '),
  }),
  'something before the marker': {
    ...all(UNREAD, {
      'no-break space': around('\u00a0'),
      'ideographic space': around('\u3000'),
      'zero-width space': around('\u200b'),
      'byte order mark': around('\ufeff'),
      'right-to-left mark': around('\u200f'),
      bullet: around('• '),
      'task item': around('- [ ] '),
      bold: around('**', '**'),
      heading: around('## '),
      struck: around('~~', '~~'),
      word: around('Note '),
      backslash: around('\\'),
      'two backslashes': around('\\\\'),
      'two colons': block(`::explanation ${MARK}`, '::'),
      'table row': `| a |\n|---|\n| ${OPENER} |\n\n${SECRET}\n\n| ::: |`,
    }),
    'wide colons': [INVALID, block(`：：：explanation ${MARK}`, '：：：')],
    references: [INVALID, block(`&colon;&colon;&colon;explanation ${MARK}`, '&colon;&colon;&colon;')],
  },
  'a mark that is not on the opening line': all(UNREAD, {
    'a paragraph of its own': block(`:::explanation\n\n${MARK}`),
    'above the block': block(`${MARK}\n\n:::explanation`),
    'on the heading of the block': block(`:::explanation\n\n### Why ${MARK}`),
    'on a heading': `## Why ${MARK}\n\n${SECRET}`,
    'behind an anchor': `## Why {#why} ${MARK}\n\n${SECRET}`,
    'on a list item': `- ${SECRET} ${MARK}`,
    'on a quote': `> ${MARK}\n> ${SECRET}`,
    'in a sentence': `${SECRET} ${MARK}`,
    'above and below the text': `${MARK}\n\n${SECRET}\n\n${MARK}`,
    'behind a link': `[${SECRET}](/p)${MARK}`,
    'in the text of a link': `[${MARK}](/p) ${SECRET}`,
    'in an address': `[a](/p?${MARK}) ${SECRET}`,
    'in the title of a link': `[a](/p "${MARK}")\n\n${SECRET}`,
    'in an alternative text': `![${MARK}](x.png)\n\n${SECRET}`,
    'in a definition': `[${MARK}]: /p\n\n${SECRET}`,
    'behind stars': `***${MARK}***\n\n${SECRET}`,
    'in a table': `| a ${MARK} |\n|---|\n| ${SECRET} |`,
    'behind two backslashes': under(`\\\\${MARK}`),
    'in a section': `---\n\n:::section-metadata\n\nstyle: dark ${MARK}\n\n:::\n\n${SECRET}`,
    'on a component': `${F}component\nname: hero\ntitle: ${SECRET} ${MARK}\n${F}`,
  }),
  'an opening line that cannot be read': {
    ...all(INVALID, {
      'above a list': `:::note ${MARK} ${MARK}\n- ${SECRET}\n\n:::`,
      'on the closing line': `:::explanation\n\n${SECRET}\n\n::: ${MARK}`,
      'the mark in inline code': block(`:::explanation \`${MARK}\``),
      'two backslashes': block(`:::explanation \\\\${MARK}`),
      'a backslash before the sign': block(':::explanation {access\\=club.read}'),
    }),
    'the sign on the next line': [UNREAD, block(':::anything access\n=club.read')],
    'the brace on the next line': [UNREAD, block(`:::explanation\\\n${MARK}`)],
  },
  'an argument that means the mark': each(
    INVALID,
    [
      '｛access＝club.read｝',
      'access:club.read',
      '(access:club.read)',
      'club.read',
      'аccess=club.read',
      'access=public',
      'acess=club',
      '{access}',
      '{club.read}',
      '[access=club.read]',
      '{access-club.read}',
    ],
    (word) => block(`:::anything ${word}`),
  ),
  'a mark with a mistake in it': each(
    UNREAD,
    [
      '{acess=club.raed}',
      '{acces: x}',
      'acess=club.read',
      'access=club.read',
      'access==club.read',
      'access:=club.read',
      'access=**club.read**',
      'access=`club.read`',
      'access=«club.read»',
      '(access: club.read)',
      '[access=club.read]',
      '[access club.read]',
      '{access club.read}',
      '{access-club.read}',
      '{access_club.read}',
      '{accessclub.read}',
      '{access→club.read}',
      '{club.read}',
      '{!club.read}',
      '{readers=club.read}',
      '{доступ=club.read}',
      '{#access=club.read}',
      '{# access=club.read}',
      '{.access club.read}',
      '{% access club.read %}',
      '{access=club}',
      '{access="club.read"}',
      `{acess=${'x'.repeat(81)} club.read}`,
    ],
    under,
  ),
  'a mark that is broken up': each(
    UNREAD,
    [
      '{acc**ess**=club.read}',
      '{**access**=club.read}',
      '{access=**club.read**}',
      '{_access_=club.read}',
      '{access=`club.read`}',
      '{access=[club.read](/p)}',
      '{access=<http://club.read>}',
      '{access=~~x~~club.read}',
      '{acc<!-- -->ess=club.read}',
      '{access\\=club.read}',
      '{&#97;&#99;cess=&#99;lub.read}',
      '{&#x00061;ccess=&#x000063;lub.read}',
      '{&#0000097;ccess=&#0000099;lub.read}',
      '{acc&shy;ess=cl&shy;ub.read}',
      '{acc&zwnj;ess=x}',
      '{&ensp;access=x}',
      '{access&NewLine;=club.read}',
      '&#123;access&equals;club.read&#x7D;',
    ],
    under,
  ),
  'a mark over two lines': all(UNREAD, {
    'behind the brace': `{\naccess=club.read} ${SECRET}`,
    'behind the sign': `{access=\nclub.read} ${SECRET}`,
    'in the right': `{access=club.\nread}\n\n${SECRET}`,
    'on an opening line': block(':::explanation {\naccess=club.read}'),
    'in the word': `{acc\ness=club.read}\n\n${SECRET}`,
    'in the word, as one paragraph': `:::explanation {ac\ncess=club.read}\n${SECRET}\n:::`,
    'in the word, with Windows line ends': block(':::anything {ac\r\ncess=club.read}'),
    'in the word, a hard one': `{ac\\\ncess=club.read}\n\n${SECRET}`,
    'in the word, in a list': `- {ac\n  cess=club.read} ${SECRET}`,
    'in the word, in a quote': `> {ac\n> cess=club.read} ${SECRET}`,
  }),
  'a mark in other letters': {
    ...letters(UNREAD, LETTERS),
    ...all(UNREAD, {
      'zero-width characters': under('{acc\u200bess=club.read}'),
      'soft hyphens': under('{ac\u00adcess=club\u00ad.read}'),
      accents: under('{áccéss=club.read}'),
      capitals: under('{ACCESS = CLUB.READ}'),
      Cyrillic: under('{ассеѕѕ=сlub.rеаd}'),
    }),
  },
  'a mark with other signs': {
    ...each(UNREAD, [...'❴⦃⎨｛﹛'], (brace) => under(`${brace}access=club.read}`)),
    ...each(UNREAD, [...'＝﹦゠꞊═⹀'], (sign) => under(`access${sign}club.read`)),
    ...each(UNREAD, [...'．。·‧․﹒'], (dot) => under(`access=club${dot}read`)),
    ...each(INVALID, [...'∶：︓﹕ː˸׃։'], (colon) => block(`${colon.repeat(3)}explanation club.read`, colon.repeat(3))),
  },
};

/** Mistakes in a mark, in code: the page shows them, and its author is told. */
export const TOLD = {
  'a forgotten fence': forgotten(`${F}js\ny()\n${F}`).replace(MARK, 'access=club.read'),
  'a forgotten fence, the right alone': forgotten(`- ${F}js\n  y()\n  ${F}`).replace(MARK, 'club.read'),
  'a fence without an end': `${F}js\nx()\n\n${block(':::explanation [access=club.read]')}`,
  'a closed fence': `${F}\n:::explanation access=club.read\n${F}`,
  'indented lines': block('    :::explanation (access: club.read)', '    :::'),
  'inline code': 'Write `access=club.read` in braces.',
};

/** What is shown, although its author may have meant to close something: the limitations of the site say so. */
export const NOT_FOUND = {
  'broken up in both words': under('{acc**ess**=club.**read**}'),
  'a reference without its end': under('&#123access=club.read}'),
  'two wrong letters that are not known': under('{ꓮꓚcess=ꓚlub.read}'),
  'another bracket': under('【access club.read】'),
  'another sign': under('access≈club.read'),
  'an arrow': under('access → club.read'),
  'another dot': under('access=club•read'),
  'another colon': block('⋮⋮⋮explanation club.read', '⋮⋮⋮'),
  'other words': under('{доступ=клуб}'),
  'an argument of another meaning': block(':::anything members'),
  'the word alone as an argument': block(':::anything access'),
  'an encoded address': `[a](/p?%7Baccess=club.read%7D) ${SECRET}`,
};

/** What a backslash shows as text. */
export const ESCAPED = {
  'in a sentence': 'Write \\{access=club.read} there.',
  'an opening line': '\\:::note \\{access=club.read}',
  'as another program escapes it': '\\:\\:\\:explanation \\{access\\=club\\.read\\}',
  'without braces': 'Write access\\=club.read there.',
};

const jsx = (before = '', fence = F) => [`${fence}jsx`, '{access}', fence].map((line) => `${before}${line}`).join('\n');
export const HARMLESS = {
  'the word in a sentence': 'You have access to the club. Access: open from 9 to 5. Access = a right.',
  'the word in braces': 'The word {access} alone.',
  'a template': 'Put {{ access }} there.',
  'an object of code': 'The answer is {"access": true}.',
  'a set': 'The set {access, refresh}.',
  formula: 'Set ${access \\in A}$.',
  'longer words': 'GET /users/{accessId}/x has {access_token} in it.',
  'the right in a sentence': 'Ask for club.read at the desk. The role is called club.read.',
  'the word and the right': 'Grant yourself access: club.read is enough.',
  'a definition': 'access : club.read is a right',
  'the setting in a sentence': 'readers: { right: club.read }',
  'another key': 'The permission {user:club.read} and {user.access}.',
  'the address of a link': 'See [docs](https://example.com/?access=club.read) or [more](/p?a=1&access=club.read).',
  'an address alone': 'https://example.com/oauth?access=club.read',
  'anchors of headings': '## Access {#access}\n\nA.\n\n## The club.read right {#club-read}',
  'a table': '| access | club.read |\n|---|---|\n| a | b |',
  'Cyrillic words': 'Доступ {ассess} и «club.read»',
  'indented code': '    const { access, user } = useAuth();',
  'a fence': `${F}jsx\nconst { access, user } = useAuth();\nreturn <A>{access && <B/>}</A>;\n${F}`,
  tildes: jsx('', '~~~'),
  'a fence in an item': `- step\n\n${jsx('  ')}`,
  'a fence in a quote': jsx('> '),
  'a fence in a longer one': `${F}\`md\n${jsx()}\n${F}\``,
  'a fence that shows the line of a fence': `${F}\n${F}js\n{access}\n${F}`,
  'a fence of a page with one that is not closed': `${jsx()}\n\nText\n\n${F}sh\nls`,
  'Windows line ends': jsx().replaceAll('\n', '\r\n'),
  'a setting in a fence': `${F}yaml\nreaders:\n  right: club.read\naccess: club.read\n${F}`,
  'a set over two lines': 'The set {access,\nrefresh} and {remote\naccess}.',
  'a container of another program': ':::note{title="x"}',
  'an argument in braces': ':::anything {scene}\n\nA.\n\n:::',
  'an argument with a longer word': ':::anything remote-access:on\n\nA.\n\n:::',
  'an argument with the right inside': ':::anything my-club.read\n\nA.\n\n:::',
};
