// Files for the viewers of Media: a small PDF, an SVG that tries everything a document may do, and one whose few lines
// ask for a hundred million shapes.

const RESOURCES = '/Resources << /Font << /F1 3 0 R >> >>';
const page = (n, at) => ({
  page: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ${RESOURCES} /Contents ${at} 0 R >>`,
  text: `BT /F1 36 Tf 72 700 Td (Page ${n}) Tj ET 0.1 0.4 0.2 rg 72 400 300 200 re f`,
});

/** A PDF of so many pages, each with its number and a green field. */
export function pdfOf(count) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (let n = 1; n <= count; n += 1) {
    const at = objects.length + 1;
    const { page: description, text } = page(n, at + 1);
    kids.push(`${at} 0 R`);
    objects.push(description, `<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${count} >>`;
  let file = '%PDF-1.4\n';
  const places = objects.map((object, i) => {
    const place = file.length;
    file += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(place).padStart(10, '0')} 00000 n \n`;
  });
  const size = objects.length + 1;
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${places.join('')}`;
  return Buffer.from(
    `${file}${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`,
    'latin1',
  );
}

const ELSEWHERE = 'https://example.com';

export const hostileSvg = () =>
  Buffer.from(`<?xml version="1.0"?>
<?xml-stylesheet href="${ELSEWHERE}/sheet.css" type="text/css"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 200 100"
  onload="window.ran = true; top.ran = true">
  <style>
    @import url("${ELSEWHERE}/import.css");
    @font-face { font-family: far; src: url("${ELSEWHERE}/font.woff2"); }
    text { font-family: far; }
    rect { fill: url("${ELSEWHERE}/paint.svg#a"); background: url("${ELSEWHERE}/back.png"); }
  </style>
  <script>top.ran = true; fetch("${ELSEWHERE}/script")</script>
  <script href="${ELSEWHERE}/script.js"/>
  <circle cx="50" cy="50" r="40" fill="#1a6b3c" data-hostile="yes" onclick="top.ran = true"/>
  <image href="${ELSEWHERE}/picture.png" width="50" height="50" onerror="top.ran = true"/>
  <image xlink:href="${ELSEWHERE}/picture2.png" width="50" height="50"/>
  <use href="${ELSEWHERE}/shapes.svg#a"/>
  <foreignObject x="100" y="0" width="100" height="100">
    <body xmlns="http://www.w3.org/1999/xhtml">
      <img src="${ELSEWHERE}/html.png" onerror="top.ran = true"/>
      <iframe src="${ELSEWHERE}/frame"></iframe>
      <script>top.ran = true</script>
    </body>
  </foreignObject>
  <a href="javascript:top.ran = true"><rect x="100" width="100" height="100" fill-opacity="0"/></a>
  <text x="100" y="60">text</text>
  <animate attributeName="onload" to="top.ran = true"/>
</svg>`);

/** Groups that name the group before ten times, eight deep. */
export function bombSvg() {
  const uses = (n) => `<use href="#g${n}"/>`.repeat(10);
  const groups = Array.from({ length: 8 }, (_, n) => `<g id="g${n + 1}">${uses(n)}</g>`);
  const shape = '<rect id="g0" width="1" height="1"/>';
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9">${shape}${groups.join('')}</svg>`);
}
