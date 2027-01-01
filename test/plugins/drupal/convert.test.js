// basic_html → Foliwake Markdown: every supported construct is rendered by
// the ENGINE's own content pipeline (processPage) and compared with the HTML
// the author wrote; every unsupported construct is a positioned problem
// naming the element and the reason (DR-9), never dropped silently.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { processPage } from '../../../dist/content/page.js';
import { convertModule, htmlModule } from './helpers.js';

const { toMarkdown, collectEmbeds, summaryOf, escapeInline } = convertModule;
const { parseFragment } = htmlModule;

const IMAGE = { ok: true, name: '../media/aaaaaaaa-0000-4000-8000-000000000001.jpg', alt: 'Media alt' };
const context = {
  embed: (key) =>
    key.uuid.endsWith('1')
      ? IMAGE
      : { ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message: `cannot read ${key.uuid}` },
  link: ({ href }) =>
    href.startsWith('/node/')
      ? { ok: true, url: '/articles/target' }
      : href.startsWith('/bad')
        ? { ok: false, code: 'DRUPAL_LINK_UNRESOLVED', message: 'unresolved' }
        : { ok: true, url: href },
};

function convert(html) {
  const parsed = parseFragment(html);
  if (!parsed.ok) return { parsed };
  return toMarkdown(parsed.children, context);
}
const markdownOf = (html) => {
  const result = convert(html);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.blocks.map((b) => b.markdown).join('\n\n');
};

// The engine's rendering of a page body (images are empty placeholders: describe is stubbed).
async function render(body) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-drupal-render-'));
  try {
    const file = path.join(root, 'en', 'page.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `---\nid: page\npath: /page\ntitle: Page\n---\n\n# Page\n\n${body}\n`);
    await mkdir(path.join(root, 'media'), { recursive: true });
    await writeFile(path.join(root, 'media', 'aaaaaaaa-0000-4000-8000-000000000001.jpg'), '');
    const media = {
      describe: async (p) => ({
        ok: true,
        width: 1,
        height: 1,
        src: `/media/${p}`,
        srcset: [{ width: 1, url: `/media/${p}` }],
      }),
    };
    const { result } = await processPage({ cwd: root, contentRoot: root, absoluteFile: file, media });
    if (result.body === null) return { html: null, diagnostics: result.diagnostics };
    return {
      html: result.body.replace(/^<h1>Page<\/h1>\n?/, '').trim(),
      diagnostics: result.diagnostics.filter((d) => d.severity === 'error'),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function roundTrip(html) {
  const md = markdownOf(html);
  const out = await render(md);
  assert.deepEqual(out.diagnostics, [], md);
  return { md, html: out.html };
}

describe('supported basic_html renders to the same HTML through the engine', () => {
  const cases = [
    [
      'paragraphs and whitespace',
      '<p>\nOne  two\nthree.\n</p>\n\n<p>Second.</p>',
      '<p>One two three.</p>\n<p>Second.</p>',
    ],
    ['headings 2–4', '<h2>Two</h2><h3>Three</h3><h4>Four</h4>', '<h2>Two</h2>\n<h3>Three</h3>\n<h4>Four</h4>'],
    ['strong and em, nested', '<p>a <strong>b <em>c</em></strong> d</p>', '<p>a <strong>b <em>c</em></strong> d</p>'],
    [
      'emphasis with edge spaces moves the spaces out',
      '<p>a<strong> b </strong>c</p>',
      '<p>a <strong>b</strong> c</p>',
    ],
    ['intraword strong', '<p>foo<strong>bar</strong>baz</p>', '<p>foo<strong>bar</strong>baz</p>'],
    ['em around strong at the start', '<p><em><strong>x</strong> y</em></p>', '<p><em><strong>x</strong> y</em></p>'],
    [
      'punctuation after emphasis',
      '<p><strong>Note:</strong> read (<em>this</em>).</p>',
      '<p><strong>Note:</strong> read (<em>this</em>).</p>',
    ],
    ['line breaks', '<p>one<br>two<br />three<br></p>', '<p>one<br>\ntwo<br>\nthree</p>'],
    [
      'links with title',
      '<p>See <a href="https://example.org/a?b=1&amp;c=2" title="The &quot;site&quot;">the site</a>.</p>',
      '<p>See <a href="https://example.org/a?b=1&#x26;c=2" title="The &#x22;site&#x22;">the site</a>.</p>',
    ],
    ['internal link rewritten', '<p><a href="/node/7">target</a></p>', '<p><a href="/articles/target">target</a></p>'],
    [
      'mailto, tel and fragment links',
      '<p><a href="mailto:a@example.org">mail</a> <a href="tel:+123">call</a> <a href="#x">here</a></p>',
      '<p><a href="mailto:a@example.org">mail</a> <a href="tel:+123">call</a> <a href="#x">here</a></p>',
    ],
    [
      'bullet list',
      '<ul><li>a</li><li>b <strong>c</strong></li></ul>',
      '<ul>\n<li>a</li>\n<li>b <strong>c</strong></li>\n</ul>',
    ],
    [
      'ordered list with start, nested bullets',
      '<ol start="3"><li>three<ul><li>x</li></ul></li><li>four</li></ol>',
      '<ol start="3">\n<li>three\n<ul>\n<li>x</li>\n</ul>\n</li>\n<li>four</li>\n</ol>',
    ],
    [
      'two lists in a row stay two lists',
      '<ul><li>a</li></ul><ul><li>b</li></ul>',
      '<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>',
    ],
    [
      'list items with paragraphs',
      '<ul><li><p>a</p></li><li><p>b</p></li></ul>',
      '<ul>\n<li>\n<p>a</p>\n</li>\n<li>\n<p>b</p>\n</li>\n</ul>',
    ],
    [
      'blockquote with paragraphs',
      '<blockquote><p>q1</p><p>q2</p></blockquote>',
      '<blockquote>\n<p>q1</p>\n<p>q2</p>\n</blockquote>',
    ],
    [
      'character references and Markdown syntax in text stay literal',
      '<p>*not em* _x_ `code` [x](y) &lt;b&gt; &amp;copy; # 1. a\\b ~ | ! &gt;</p>',
      '<p>*not em* _x_ `code` [x](y) &#x3C;b> &#x26;copy; # 1. a\\b ~ | ! ></p>',
    ],
    [
      'block-starting text at line starts stays text',
      '<p>1. one<br>- two<br>+ three<br>&gt; four<br>## five<br>===<br>~~~</p>',
      '<p>1. one<br>\n- two<br>\n+ three<br>\n> four<br>\n## five<br>\n===<br>\n~~~</p>',
    ],
    ['non-breaking spaces are kept', '<p>a&nbsp;b</p>', '<p>a b</p>'],
    [
      'drupal-media embed',
      '<drupal-media data-entity-type="media" data-entity-uuid="aaaaaaaa-0000-4000-8000-000000000001" ' +
        'data-view-mode="default"></drupal-media>',
      '<p><img src="/media/media/aaaaaaaa-0000-4000-8000-000000000001.jpg" ' +
        'srcset="/media/media/aaaaaaaa-0000-4000-8000-000000000001.jpg 1w" ' +
        'sizes="(max-width: 68rem) 100vw, 68rem" width="1" height="1" alt="Media alt"></p>',
    ],
    [
      'uploaded image with alt',
      '<p>x <img data-entity-type="file" data-entity-uuid="aaaaaaaa-0000-4000-8000-000000000001" ' +
        'src="/sites/default/files/a.jpg" alt="Own alt" width="10" height="5"></p>',
      '<p>x <img src="/media/media/aaaaaaaa-0000-4000-8000-000000000001.jpg" ' +
        'srcset="/media/media/aaaaaaaa-0000-4000-8000-000000000001.jpg 1w" ' +
        'sizes="(max-width: 68rem) 100vw, 68rem" width="1" height="1" alt="Own alt"></p>',
    ],
    [
      'adjacent bold runs continue one run (no "**a****b**")',
      '<p><strong>a</strong><strong>b</strong> c</p>',
      '<p><strong>ab</strong> c</p>',
    ],
    ['adjacent italic runs continue one run', '<p>x<em>a</em><em>b</em>y</p>', '<p>x<em>ab</em>y</p>'],
    [
      'adjacent runs with a space between stay two',
      '<p><strong>a</strong> <strong>b</strong></p>',
      '<p><strong>a</strong> <strong>b</strong></p>',
    ],
    ['italic then bold, touching', '<p>x<em>a</em><strong>b</strong>y</p>', '<p>x<em>a</em><strong>b</strong>y</p>'],
    ['bold then italic, touching', '<p><strong>a</strong><em>b</em></p>', '<p><strong>a</strong><em>b</em></p>'],
    [
      'bold inside bold adds nothing',
      '<p><strong>x <strong>y</strong> z</strong></p>',
      '<p><strong>x y z</strong></p>',
    ],
    ['italic wrapping bold exactly', '<p><em><strong>x</strong></em></p>', '<p><em><strong>x</strong></em></p>'],
    [
      'bold wrapping italic exactly renders as italic wrapping bold (same text and formatting)',
      '<p><strong><em>x</em></strong></p>',
      '<p><em><strong>x</strong></em></p>',
    ],
    ['bold ending with italic', '<p><strong>a <em>b</em></strong></p>', '<p><strong>a <em>b</em></strong></p>'],
    ['bold starting with italic', '<p><strong><em>a</em> b</strong></p>', '<p><strong><em>a</em> b</strong></p>'],
    [
      'italic, bold and link boundaries',
      '<p><em>a</em><a href="https://x.org"><strong>b</strong></a><em>c</em></p>',
      '<p><em>a</em><a href="https://x.org"><strong>b</strong></a><em>c</em></p>',
    ],
    [
      'bare text and inline elements at the top level form a paragraph',
      'Loose <em>text</em>.',
      '<p>Loose <em>text</em>.</p>',
    ],
  ];
  for (const [name, input, expected] of cases) {
    test(name, async () => {
      const { md, html } = await roundTrip(input);
      assert.equal(html, expected, `Markdown:\n${md}`);
    });
  }

  test('comments are skipped (not visible), empty paragraphs are warnings', () => {
    const result = convert('<p>a<!-- hidden --></p><p> </p><p>b</p>');
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.blocks.map((b) => b.markdown),
      ['a', 'b'],
    );
    assert.deepEqual(
      result.warnings.map((w) => w.message),
      ['an empty paragraph was skipped'],
    );
  });

  test('blocks carry their body position', () => {
    const result = convert('<p>a</p>\n<h2>b</h2>');
    assert.deepEqual(
      result.blocks.map((b) => [b.element, b.line, b.column]),
      [
        ['<p>', 1, 1],
        ['<h2>', 2, 1],
      ],
    );
  });

  test('dropped non-content attributes are warnings naming the attribute', () => {
    const result = convert('<p><a href="https://example.org" target="_blank" rel="noopener" hreflang="en">x</a></p>');
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.warnings.map((w) => w.message.split(' has ')[0]),
      ['the target attribute of <a>', 'the rel attribute of <a>', 'the hreflang attribute of <a>'],
    );
  });

  test('collectEmbeds lists media and file embeds once, in order', () => {
    const parsed = parseFragment(
      '<drupal-media data-entity-type="media" ' +
        'data-entity-uuid="aaaaaaaa-0000-4000-8000-000000000002"></drupal-media><p><img data-entity-type="file" ' +
        'data-entity-uuid="aaaaaaaa-0000-4000-8000-000000000003"><img data-entity-type="file" ' +
        'data-entity-uuid="aaaaaaaa-0000-4000-8000-000000000003"></p>',
    );
    assert.deepEqual(collectEmbeds(parsed.children), [
      { kind: 'media', uuid: 'aaaaaaaa-0000-4000-8000-000000000002' },
      { kind: 'file', uuid: 'aaaaaaaa-0000-4000-8000-000000000003' },
    ]);
  });

  test('summary: first paragraph with text, plain, cut at a word', () => {
    const long = `${'word '.repeat(60)}end`;
    assert.equal(
      summaryOf(parseFragment('<h2>x</h2><p> </p><p>First <strong>one</strong>.</p><p>second</p>').children),
      'First one.',
    );
    const cut = summaryOf(parseFragment(`<p>${long}</p>`).children);
    assert.ok(cut.length <= 201 && cut.endsWith('word…'), cut);
    assert.equal(summaryOf(parseFragment('<h2>only a heading</h2>').children), null);
  });

  test('escapeInline neutralizes every inline construct', async () => {
    const nasty = '<script>x</script> **b** _i_ `c` [l](u) ![i](u) &amp; \\ # <http://x>';
    const out = await render(escapeInline(nasty));
    assert.deepEqual(out.diagnostics, []);
    assert.equal(
      out.html,
      '<p>&#x3C;script>x&#x3C;/script> **b** _i_ `c` [l](u) ![i](u) &#x26;amp; \\ # &#x3C;http://x></p>',
    );
  });
});

describe('unsupported or malformed HTML is a problem naming the element and the reason', () => {
  const cases = [
    [
      '<table><tr><td>x</td></tr></table>',
      'DRUPAL_HTML_UNSUPPORTED',
      /<table> is not supported: tables have no Foliwake Markdown form/,
    ],
    ['<p>x</p><iframe src="https://example.org"></iframe>', 'DRUPAL_HTML_MALFORMED', /<iframe> is not allowed/],
    [
      '<p style="color:red">x</p>',
      'DRUPAL_HTML_UNSUPPORTED',
      /<p> has the attribute style: inline styles are not published/,
    ],
    [
      '<p class="text-align-center">x</p>',
      'DRUPAL_HTML_UNSUPPORTED',
      /<p> has the attribute class: classes are not published/,
    ],
    ['<h1>Big</h1>', 'DRUPAL_HTML_UNSUPPORTED', /<h1> is not supported: the page title is the only level-1 heading/],
    ['<h5>x</h5>', 'DRUPAL_HTML_UNSUPPORTED', /<h5> is not supported/],
    ['<h2 id="anchor">x</h2>', 'DRUPAL_HTML_UNSUPPORTED', /anchors \(id\)/],
    ['<p><span>x</span></p>', 'DRUPAL_HTML_UNSUPPORTED', /<span> is not supported/],
    ['<p><code>x</code></p>', 'DRUPAL_HTML_UNSUPPORTED', /<code> is not supported/],
    ['<hr>', 'DRUPAL_HTML_UNSUPPORTED', /<hr> is not supported/],
    [
      '<p><img src="https://cdn.example.org/a.jpg" alt="x"></p>',
      'DRUPAL_HTML_UNSUPPORTED',
      /only images uploaded to Drupal are supported/,
    ],
    [
      '<drupal-media data-entity-type="media" data-entity-uuid="aaaaaaaa-0000-4000-8000-000000000001" ' +
        'data-caption="Hi"></drupal-media>',
      'DRUPAL_HTML_UNSUPPORTED',
      /captions are not part of the supported subset/,
    ],
    [
      '<drupal-media data-entity-type="media" data-entity-uuid="aaaaaaaa-0000-4000-8000-000000000009"></drupal-media>',
      'DRUPAL_MEDIA_UNSUPPORTED',
      /cannot read/,
    ],
    ['<p><a href="/bad/x">x</a></p>', 'DRUPAL_LINK_UNRESOLVED', /unresolved/],
    ['<p><a>x</a></p>', 'DRUPAL_HTML_UNSUPPORTED', /a link without an address/],
    ['<h2>a<br>b</h2>', 'DRUPAL_HTML_UNSUPPORTED', /a line break inside a heading/],
    [
      '<p><em><strong>a</strong></em><strong>b</strong></p>',
      'DRUPAL_HTML_UNSUPPORTED',
      /touches other bold\/italic markup/,
    ],
    ['<p><strong>"Quoted"</strong>word</p>', 'DRUPAL_HTML_UNSUPPORTED', /cannot be written as Markdown emphasis/],
    ['<p>a<p>b</p></p>', 'DRUPAL_HTML_MALFORMED', /<p> \(line 1, column 1\) has no end tag/],
    ['<ol type="a"><li>x</li></ol>', 'DRUPAL_HTML_UNSUPPORTED', /<ol> has the attribute type/],
    ['<p onclick="x()">x</p>', 'DRUPAL_HTML_UNSUPPORTED', /event handlers are never published/],
  ];
  for (const [input, code, message] of cases) {
    test(input, () => {
      const result = convert(input);
      const problem = result.parsed ? result.parsed.problem : result.ok ? null : result.problems[0];
      assert.ok(problem, `must be refused: ${JSON.stringify(result)}`);
      assert.equal(problem.code, code);
      assert.match(problem.message, message);
      assert.ok(problem.line >= 1 && problem.column >= 1);
    });
  }

  // The parse5 reader refuses every repair the HTML parser would make silently (no silent loss).
  const malformed = [
    ['<p>x', /<p> \(line 1, column 1\) has no end tag <\/p>/],
    ['<p>a<p>b</p>', /<p> \(line 1, column 1\) has no end tag/],
    ['<ul><li>a<li>b</li></ul>', /<li> \(line 1, column 5\) has no end tag/],
    ['<p>x</em></p>', /the end tag <\/em> at line 1, column 5 closes no open element/],
    ['</p>', /the end tag <\/p> at line 1, column 1 closes no open element|created by the HTML parser/],
    ['<p>x</br></p>', /<br> was created by the HTML parser|the end tag <\/br> closes no open element/],
    ['<p>a<strong>b<em>c</strong>d</em>e</p>', /has no end tag|created by the HTML parser|closes no open element/],
    ['<p><a href="https://a.org">x<a href="https://b.org">y</a></a></p>', /has no end tag|closes no open element/],
    ['<p>&bogus;</p>', /an unknown character reference/],
    ['<p>&copy x</p>', /a character reference without its ";"/],
    ['<p>&#0;</p>', /a character reference to NUL/],
    ['<p>a\u0000b</p>', /a NUL character/],
    ['<p>a < b</p>', /a "<" that does not start a tag/],
    ['<p a="1" a="2">x</p>', /an attribute written twice/],
    ['<p a="1"b="2">x</p>', /attributes not separated by spaces/],
    ["<p title=a'b>x</p>", /an unquoted attribute value with a quote/],
    ['<p title=`x`>y</p>', /an unquoted attribute value with a quote/],
    ['<p title="x>y</p>', /a tag that is never closed/],
    ['<!DOCTYPE html><p>x</p>', /DOCTYPE/],
    ['<p>x</p><!doctype html>', /DOCTYPE/],
    // Start tags the parser discards silently, and content it moves.
    ['<p>a</p><tr><td>b', /the start tag <tr> at line 1, column 9 was discarded by the HTML parser/],
    ['<p>a</p><tr><td>b</td></tr>', /the start tag <tr> .* was discarded/],
    ['<p>x</p><td>y</td>', /the start tag <td> .* was discarded/],
    ['<p>x</p>\n<th>y</th><p>z</p>', /<th>|discarded|moved/],
    ['<p><col></p>', /the start tag <col> .* was discarded/],
    ['<p>x</p><colgroup></colgroup>', /<colgroup> .* was discarded|discarded/],
    ['<body onload="alert(1)"><p>x</p>', /the start tag <body> at line 1, column 1 was discarded/],
    ['<html><p>x</p></html>', /the start tag <html> .* was discarded/],
    ['<p>x</p><head></head>', /the start tag <head> .* was discarded/],
    ['<form><form></form></form>', /the start tag <form> at line 1, column 7 was discarded/],
    ['<table>x<tr><td>y</td></tr></table>', /was moved by the HTML parser/],
    ['<table><tr><td>y</td></tr><p>z</p></table>', /was moved by the HTML parser|discarded/],
    ['<p>a<strong>b<em>c</strong>d</em>e</p>', /has no end tag|created by the HTML parser|closes no open element/],
    ['<p><strong>a<p>b</p></strong></p>', /has no end tag|closes no open element|created by the HTML parser|moved/],
    ['<p><![CDATA[x]]></p>', /a CDATA section/],
    ['<p>x<!-- open', /an HTML comment that is never closed/],
    ['<p>x</p><! bogus>', /a "<!" that is not a comment/],
    ['<script>alert(1)</script>', /<script> is not allowed/],
    ['<p>x</p><style>p{}</style>', /<style> is not allowed/],
    ['<p><svg><circle></circle></svg></p>', /<svg>.*is not allowed/],
    ['<strong/>', /a self-closing tag on an element that needs an end tag/],
  ];
  for (const [input, message] of malformed) {
    test(`malformed: ${input}`, () => {
      const parsed = parseFragment(input);
      assert.equal(parsed.ok, false, JSON.stringify(parsed));
      assert.equal(parsed.problem.code, 'DRUPAL_HTML_MALFORMED');
      assert.match(parsed.problem.message, message);
      assert.ok(parsed.problem.line >= 1 && parsed.problem.column >= 1);
    });
  }

  test('lossless entities, bare ampersands, quoting and end-tag look-alikes in attributes or comments', async () => {
    const cases = [
      ['<p>AT&T &amp; caf&eacute; &hellip; &#x2603; &nbsp;x</p>', '<p>AT&#x26;T &#x26; café … ☃ \u00a0x</p>'],
      [
        '<p><a href="https://x.org" title="a &quot;b&quot; </p> c">x</a></p>',
        '<p><a href="https://x.org" title="a &#x22;b&#x22; </p> c">x</a></p>',
      ],
      ['<p>x<!-- </p> hidden --></p><p>y</p>', '<p>x</p>\n<p>y</p>'],
      ['<P>Upper <STRONG>case</STRONG></P>', '<p>Upper <strong>case</strong></p>'],
      ['<p>one<br/>two<br>three</p>', '<p>one<br>\ntwo<br>\nthree</p>'],
      ['<ul><li>a<!-- c --></li><li>b</li></ul>', '<ul>\n<li>a</li>\n<li>b</li>\n</ul>'],
    ];
    for (const [input, expected] of cases) {
      const { html } = await roundTrip(input);
      assert.equal(html, expected, input);
    }
  });

  test('table parts outside a table reach the allowlist and are refused by name', () => {
    for (const [html, element] of [
      ['<th>x</th>', '<th>'],
      ['<tbody><tr><td>x</td></tr></tbody>', '<tbody>'],
      ['<caption>c</caption>', '<caption>'],
      ['<thead></thead>', '<thead>'],
    ]) {
      const result = convert(html);
      assert.equal(result.ok, false, html);
      const problem = result.parsed ? result.parsed.problem : result.problems[0];
      assert.ok(
        problem.message.includes(element) || problem.element === element,
        `${html}: ${JSON.stringify(problem)}`,
      );
    }
  });

  test('"<!DOCTYPE" as content in a link title, a comment or character references', async () => {
    const cases = [
      ['<p><a href="/x" title="<!DOCTYPE html>">x</a></p>', '<p><a href="/x" title="<!DOCTYPE html>">x</a></p>'],
      ['<p>x<!-- <!DOCTYPE html> --></p>', '<p>x</p>'],
      ['<p>&lt;!DOCTYPE html&gt;</p>', '<p>&#x3C;!DOCTYPE html></p>'],
    ];
    for (const [input, expected] of cases) {
      const { html } = await roundTrip(input);
      assert.equal(html, expected, input);
    }
  });

  test('a table with implied parts is reported as an unsupported <table>, not as a parser repair', () => {
    const result = convert('<table><tr><td>x</td></tr></table>');
    assert.equal(result.problems[0].element, '<table>');
  });

  test('every problem of a body is collected, not only the first', () => {
    const result = convert('<table></table><p style="x">a</p><h6>b</h6>');
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.problems.map((p) => p.element),
      ['<table>', '<p>', '<h6>'],
    );
  });

  test('positions are line and column in the field value', () => {
    const result = convert('<p>ok</p>\n\n  <table></table>');
    assert.deepEqual([result.problems[0].line, result.problems[0].column], [3, 3]);
  });

  test('deep nesting is a clean problem with a position, never a stack overflow', () => {
    const nested = (open, close, levels) => `${open.repeat(levels)}x${close.repeat(levels)}`;
    const inputs = [
      `<p>${nested('<em>', '</em>', 10_000)}</p>`,
      nested('<blockquote>', '</blockquote>', 10_000),
      nested('<ul><li>', '</li></ul>', 5_000),
      `<p>${nested('<em>', '</em>', 101)}</p>`,
    ];
    for (const input of inputs) {
      const parsed = parseFragment(input);
      assert.equal(parsed.ok, false, input.slice(0, 40));
      assert.equal(parsed.problem.code, 'DRUPAL_HTML_MALFORMED');
      assert.match(parsed.problem.message, /nested more than 100 levels deep/);
      assert.ok(parsed.problem.line >= 1 && parsed.problem.column > 1);
    }
    assert.equal(convert(`<p>${nested('<em>', '</em>', 99)}</p>`).ok, true, '100 levels are still read');
  });
});
