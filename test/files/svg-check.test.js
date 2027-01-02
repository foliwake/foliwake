// What an SVG may hold to be a picture of Media, and what its size is (src/files/svg/): the rules one by one, each with
// the spellings that try to pass by it. The file is taken or refused as it is; nothing is taken out of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { PARTS_MAX } from '../../dist/files/svg/parts.js';
import { readSvg } from '../../dist/files/svg/read-svg.js';

const T = { timeout: 20_000 };
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
const svg = (inside, attributes = 'viewBox="0 0 40 20"') =>
  `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${inside}</svg>`;
const read = (text) => readSvg(Buffer.from(text));
const sizeOf = (attributes) => Object.values(read(svg('', attributes)));

/** Refused, for this reason; `line`: where. */
function refused(text, why, line) {
  const bytes = typeof text === 'string' ? Buffer.from(text) : text;
  assert.throws(
    () => readSvg(bytes),
    (error) => {
      assert.equal(error.constructor.name, 'SvgRefusal', error.stack);
      assert.match(error.message, why);
      if (line !== undefined) assert.equal(error.line, line, error.message);
      return true;
    },
    String(text).slice(0, 200),
  );
}

describe('what drawing programs write is taken', () => {
  const PROLOGUE =
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!-- Made by hand -->\n' +
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n';

  test('a prologue, notes of the program, style sheets, parts used again and embedded pictures', T, () => {
    const text = `${PROLOGUE}${svg(
      `<?xpacket begin="x"?>
      <metadata><r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><r:li r:resource="http://example.com/"/>
      </r:RDF></metadata>
      <style type="text/css"><![CDATA[ .a { fill: url(#g); font-family: 'Sans\\, Bold' } @media print { .a { } } ]]></style>
      <defs><linearGradient id="g"><stop offset="0"/></linearGradient><path id="p" d="M0 0h4"/></defs>
      <g class="a" transform="matrix(1 0 0 1 0 0)" style="fill:url( '#g' )"><use xlink:href="#p"/></g>
      <image href="data:image/png;base64,AAAA" width="1" height="1"/><text>1 &lt; 2 &#38; &#x416;</text>`,
      `${XLINK} width="40" height="20"`,
    )}\n<!-- end -->\n`;
    assert.deepEqual(read(text), { width: 40, height: 20 });
    assert.deepEqual(read(`\ufeff${text}`), { width: 40, height: 20 }, 'with a byte order mark');
  });

  test('a prefix for the namespace of SVG, and an older declaration over ASCII text', T, () => {
    const prefixed = '<s:svg xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><s:path d=""/></s:svg>';
    assert.deepEqual(read(prefixed), { width: 40, height: 20 });
    assert.deepEqual(read(`<?xml version="1.0" encoding="iso-8859-1"?>${svg('<g/>')}`), { width: 40, height: 20 });
  });
});

describe('the size', () => {
  test('is that of width and height, in any absolute unit', () => {
    assert.deepEqual(sizeOf('width="120" height="60px"'), [120, 60]);
    assert.deepEqual(sizeOf('width="1in" height="72pt" viewBox="0 0 5 5"'), [96, 96]);
    assert.deepEqual(sizeOf('width="2.54cm" height="25.4mm"'), [96, 96]);
    assert.deepEqual(sizeOf('width="0.2" height="1e2"'), [1, 100]);
  });

  test('of one side follows from the shape of the viewBox, and without both it is the viewBox', () => {
    assert.deepEqual(sizeOf('width="100" viewBox="0 0 40 20"'), [100, 50]);
    assert.deepEqual(sizeOf('height="100" viewBox="0,0,40,20"'), [200, 100]);
    assert.deepEqual(sizeOf('viewBox="-5 -5 40.4 20"'), [40, 20]);
    assert.deepEqual(sizeOf('width="100%" height="2em" viewBox="0 0 40 20"'), [40, 20]);
  });

  test('of a viewBox with small units keeps its shape', () => {
    assert.deepEqual(sizeOf('viewBox="0 0 1 0.7"'), [100, 70]);
    assert.deepEqual(sizeOf('viewBox="0 0 24 24"'), [24, 24]);
  });

  test('has to be there: a page keeps room for the picture', () => {
    for (const none of ['', 'width="10"', 'width="100%" height="100%"', 'width="0" height="5"', 'viewBox="0 0 0 9"']) {
      refused(svg('', none), /gives no size/, 1);
    }
    refused(svg('', 'viewBox="0 0 1e6 1e6"'), /gives no size/);
    refused(svg('', 'width="1e9" height="1e9"'), /gives no size/);
  });
});

describe('a file that is no SVG', () => {
  test('a web page under the name of an SVG', () => {
    refused('<!doctype html><html><body><script>alert(1)</script></body></html>', /declaration/, 1);
    refused('<html><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/></html>', /is no SVG/, 1);
    refused('<html xmlns="http://www.w3.org/1999/xhtml"></html>', /is no SVG/);
    refused(svg('<b xmlns="http://www.w3.org/1999/xhtml">x</b>'), /web page/);
    refused(svg('<h:iframe xmlns:h="http://www.w3.org/1999/&#120;html"/>'), /web page/);
    refused(`hello ${svg('')}`, /text outside/);
  });

  test('an SVG without its namespace, which no browser draws', () => {
    refused('<svg viewBox="0 0 1 1"/>', /is no SVG/);
    refused('<svg xmlns="http://example.com/" viewBox="0 0 1 1"/>', /is no SVG/);
    refused('<x:svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://example.com/" viewBox="0 0 1 1"/>', /is no SVG/);
  });

  test('one that is cut short or not well formed', () => {
    refused('', /no element/);
    refused(svg('<g>\n<path></g>'), /closes nothing/, 2);
    refused(svg('').slice(0, -3), /closes nothing/);
    refused('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><g>', /g is not closed/);
    refused(svg('') + svg(''), /more than one outer element/);
    refused(svg('<g a="1" a="2"/>'), /twice/);
    refused(svg('<g a="1"b="2"/>'), /without a space/);
    refused(svg('<g a=1 />'), /no value in quotes/);
    refused(svg('<g a="<"/>'), /does not end/);
    refused(svg('<!-- a -- b -->'), /comment/);
    refused(svg('<use xlink:href="#a"/>'), /"xlink:" undeclared/);
    refused(svg('\u0000'), /no XML text may have/);
    refused(svg('<g a="&#0;"/>'), /unknown entity/);
  });
});

describe('the encoding', () => {
  const utf16 = (text) => Buffer.from(text, 'utf16le');

  test('compressed and UTF-16 files are named as what they are', () => {
    refused(gzipSync(svg('')), /compressed \(svgz\)/);
    refused(utf16(`\ufeff${svg('')}`), /UTF-16/);
    refused(utf16(`\ufeff${svg('')}`).swap16(), /UTF-16/);
    refused(utf16(svg('')), /UTF-16/);
    refused(Buffer.concat([Buffer.from(svg('')), Buffer.from([0xff])]), /not UTF-8/);
  });

  test('no declaration can have a browser read other text than was looked at', () => {
    for (const encoding of ['UTF-7', 'utf-16', 'shift_jis', 'x-user-defined']) {
      refused(`<?xml version="1.0" encoding="${encoding}"?>${svg('')}`, /encoding other than UTF-8/, 1);
    }
    refused(`<?xml version="1.0" encoding="iso-8859-1"?>${svg('<text>é</text>')}`, /other than UTF-8/);
    refused(`<?xml version="1.0" x=">" encoding="utf-7"?>${svg('')}`, /not one of XML 1\.0/);
    refused(`<?xml version="1.1"?>${svg('')}`, /not one of XML 1\.0/);
    refused(`\n<?xml version="1.0" encoding="utf-7"?>${svg('')}`, /XML instruction/, 2);
  });
});

describe('what a browser would run or change', () => {
  test('scripts, in any prefix and letters', () => {
    refused(svg('\n\n<script>alert(1)</script>'), /a script/, 3);
    refused(svg('<s:script xmlns:s="http://www.w3.org/2000/svg" href="data:,alert(1)"/>'), /a script/);
    refused(svg('<SCRIPT/>'), /a script/);
  });

  test('event attributes, on the outer element too', () => {
    refused(svg('', 'viewBox="0 0 1 1" onload="alert(1)"'), /a script \(onload\)/, 1);
    refused(svg('\n<g\nonclick="x()"/>'), /a script \(onclick\)/, 2);
    refused(svg('<g ONFOCUS="x()"/>'), /a script/);
  });

  test('parts of web pages and animations', () => {
    refused(svg('<foreignObject><p/></foreignObject>'), /no SVG \(foreignObject\)/);
    refused(svg('<a><set attributeName="href" to="javascript:alert(1)"/></a>'), /an animation/);
    for (const name of ['animate', 'animateTransform', 'animateMotion']) refused(svg(`<${name}/>`), /an animation/);
    refused(svg('<style>@keyframes a { to { x: 1 } }</style>'), /an animation/);
    refused(svg('<style>@-webkit-keyframes a { }</style>'), /an animation/);
  });

  test('a style sheet or script named before the document', () => {
    refused(`<?xml-stylesheet href="http://example.com/a.xsl"?>${svg('')}`, /XML instruction/);
    refused(svg('<?XML-stylesheet href="a"?>'), /XML instruction/);
  });
});

describe('what a browser would fetch', () => {
  const OUTSIDE = /names something outside the file/;

  test('addresses of pictures, parts and links', () => {
    for (const address of ['http://example.com/a.png', '//example.com/a', 'a.svg#p', 'javascript:alert(1)', '']) {
      refused(svg(`\n<image href="${address}"/>`), OUTSIDE, 2);
      refused(svg(`<use xlink:href="${address}"/>`, `${XLINK} viewBox="0 0 1 1"`), OUTSIDE);
    }
    refused(svg('<a href="&#106;avascript:alert(1)"/>'), OUTSIDE);
    refused(svg('<image href="data:image/svg+xml,%3Csvg/%3E"/>'), OUTSIDE);
    refused(svg('<image href="data:text/html,x"/>'), OUTSIDE);
    refused(svg('<g xml:base="http://example.com/"/>'), /xml:base/);
  });

  test('addresses in styles, however they are written', () => {
    refused(svg('<g style="fill:url(http://example.com/a)"/>'), OUTSIDE);
    refused(svg('<g fill="URL( &quot;http://example.com/a&quot; )"/>'), OUTSIDE);
    refused(svg('<g style="fill:\\75\\52 l(http://example.com/a)"/>'), OUTSIDE);
    refused(svg('<style>g{fill:ur<!-- -->l(//example.com)}</style>'), OUTSIDE);
    refused(svg('<style>g{fill:ur<![CDATA[l(//example.com)}]]></style>'), OUTSIDE);
    refused(svg('<style>g{content:"/*";fill:url(//example.com);x:"*/"}</style>'), OUTSIDE);
    refused(svg('<style>@import "http://example.com/a.css";</style>'), /@import/);
    refused(svg('<style>@\\69mport "http://example.com/a.css";</style>'), /@import/);
    refused(svg('<g style="mask:-webkit-image-set(&apos;//example.com/a&apos; 1x)"/>'), /image-set/);
    refused(svg('<style>@font-face{src:url(https://example.com/a.woff2)}</style>'), OUTSIDE);
  });

  test('a font and a picture of pixels inside the file are its own', () => {
    assert.ok(read(svg('<style>@font-face{src:url("data:font/woff2;base64,AA")}</style>')));
    assert.ok(read(svg('<g style="mask:url(data:image/webp;base64,AA)"/>')));
  });
});

describe('what would cost too much', () => {
  test('entities of its own are refused, be they a bomb or a file of the computer', T, () => {
    const bomb = '<!DOCTYPE svg [\n<!ENTITY a "xxxxxxxxxx"><!ENTITY b "&a;&a;&a;&a;&a;&a;">]>';
    refused(`${bomb}${svg('<text>&b;</text>')}`, /defines entities of its own/, 1);
    refused(`<!DOCTYPE svg SYSTEM "a.dtd" [<!ENTITY x SYSTEM "file:///etc/hosts">]>${svg('&x;')}`, /entities/);
    refused(svg('<text>&nbsp;</text>'), /unknown entity: "&nbsp;/);
    refused(svg('<!ENTITY a "b">'), /declaration/);
  });

  test('a nesting of elements as deep as the file is long', T, () => {
    assert.ok(read(svg('<g>'.repeat(200) + '</g>'.repeat(200))));
    refused(svg('<g>'.repeat(300) + '</g>'.repeat(300)), /nests more than 256/);
  });

  test('a file over 5 MB is not read', T, () => {
    refused(Buffer.alloc(5 * 1024 * 1024 + 1, 32), /at most 5 MB/);
  });

  /** Ten times what the group before holds, `levels` times over. */
  const tenfold = (levels, use) =>
    Array.from({ length: levels }, (_, n) => `<g id="g${n + 1}">${use(`g${n}`).repeat(10)}</g>`).join('');

  test('a few lines that ask for billions of shapes', T, () => {
    const first = '<g id="g0"><path/></g>';
    refused(svg(first + tenfold(9, (id) => `<use href="#${id}"/>`)), /more than 100000 parts/);
    refused(svg(first + tenfold(9, (id) => `<use href="#%67${id.slice(1)}"/>`)), /parts to draw/);
    refused(svg(first + tenfold(9, (id) => `<g mask="url(#${id})"/>`)), /parts to draw/);
    assert.ok(read(svg(first + tenfold(2, (id) => `<use href="#${id}"/>`))));
  });

  test('a circle of parts that name each other ends', T, () => {
    assert.ok(read(svg('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/><use href="#b"/></g>')));
  });

  test('more elements than a page can take', T, () => {
    refused(svg('<g/>'.repeat(PARTS_MAX)), /parts to draw/);
  });

  test('a hostile file of 5 MB is judged in time that grows with its length alone', T, () => {
    const long = 5_000_000;
    const files = [
      svg(`<g fill="url(${' '.repeat(long)}"/>`),
      svg(`<g fill="${'url(#a) '.repeat(long / 8)}"/><g id="a">${'<g/>'.repeat(1000)}</g>`).slice(0, long),
      svg(`<g a="${'&amp;'.repeat(long / 5)}"/>`).slice(0, long),
      svg(`<g a="${'\\'.repeat(long)}"/>`).slice(0, long),
      `<!DOCTYPE svg${' '.repeat(long)}`,
      svg('<!--'.repeat(long / 4)).slice(0, long),
      svg('', `width="${'1'.repeat(long)}x"`).slice(0, long),
    ];
    for (const text of files) {
      const from = performance.now();
      try {
        readSvg(Buffer.from(text.slice(0, 5 * 1024 * 1024)));
      } catch (error) {
        assert.equal(error.constructor.name, 'SvgRefusal', error.stack);
      }
      const took = performance.now() - from;
      assert.ok(took < 4_000, `${text.slice(0, 90)}: ${took} ms`);
    }
  });
});
