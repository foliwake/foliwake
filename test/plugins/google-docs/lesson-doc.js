// The Google Docs form of fixtures/lesson.source.md (an invented gardening lesson in the structure of two real lessons, as documents.get would answer for a document an author wrote by the block-table
// convention: Title, Subtitle, a Heading 2 per slide with its `{#id}`, block tables `block | name [word]` with
// labelled rows (rows deliberately not in definition order in places), answers marked `[x]` / `[ ]` (and once
// `☑`), an answer explanation as a nested bullet, inserted images with alt text and a caption paragraph. TEST-ONLY.
import { createHash } from 'node:crypto';

import sharp from 'sharp';

import { DocBuilder, bulletParagraph, paragraph, run } from '../google-drive-markdown/docs-helpers.js';

/** The lesson's image files, distinct small PNGs (name → bytes), as `images/` of the lesson folder holds them. */
export async function lessonImages() {
  const names = [
    'tools-intro-v2.png',
    'tool-up-front-v2.png',
    'tool-down-flank-v2.png',
    'tool-forward-left-v2.png',
    'plant-watering--T1-cycle-1.png',
    'plant-watering--T1-cycle-2.png',
    'plant-watering--T1-cycle-3.png',
  ];
  const out = new Map();
  for (const [i, name] of names.entries()) {
    const background = { r: 20 * i, g: 255 - 20 * i, b: 100 };
    out.set(name, await sharp({ create: { width: 3 + i, height: 2, channels: 3, background } }).png().toBuffer());
  }
  return out;
}

/** The media name a Drive-folder document gives an image (content-addressed, readers/doc-page.js). */
export const mediaName = (bytes) => `doc-media/${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.png`;

const block = (doc, opener, rows) => doc.table([['block', opener], ...rows]);
const answers = (...items) => items.map(([level, text]) => bulletParagraph([text], level));

/**
 * The document, and the inline object ID → media name map readPage would pass to the converter.
 * @param {Map<string, Uint8Array>} images
 */
export function lessonDoc(images) {
  const doc = new DocBuilder().title('Садовые инструменты').subtitle('Как выбрать инструмент для работы на грядке и не навредить растениям.');
  /** @type {Map<string, { name: string }>} */
  const names = new Map();
  const picture = (file, alt) => {
    const element = doc.image(`https://lh7-rt.googleusercontent.com/docsz/${file}?key=k`, alt);
    names.set(element.inlineObjectElement.inlineObjectId, { name: mediaName(images.get(file)) });
    return paragraph([element]);
  };
  introSlide(doc, picture);
  stopSlide(doc, picture);
  flankSlide(doc, picture);
  tramSlide(doc, picture);
  cycleSlide(doc, picture);
  multipleSlide(doc, picture);
  return { doc: doc.json(), names };
}

function introSlide(doc, picture) {
  doc.heading(2, 'Как выбрать инструмент {#intro}');
  block(doc, 'scene garden-tools/intro', [['Картинки', [picture('tools-intro-v2.png', 'Садовник в зелёном фартуке стоит у грядки, на столе разложены лопата и грабли.')]]]);
  doc.text('Представьте, что вы весной готовите грядку к посадке. Перед вами лежат несколько инструментов. Разберём по одному, для чего служит каждый и когда его стоит брать.');
  const goals = ['Посмотрите на инструмент и разберите правило', 'Ответьте на короткий вопрос', 'Выберите нужные приёмы работы без подсказки'];
  block(doc, 'goals', [['Цели', goals.map((g) => bulletParagraph([g]))]]);
}

function stopSlide(doc, picture) {
  doc.heading(2, 'Лопата воткнута — отдыхаем {#T1-up}');
  block(doc, 'scene garden-tools/T1-up', [
    ['Картинки', [picture('tool-up-front-v2.png', 'Садовник: лопата воткнута в землю, вид спереди')]],
    ['Подписи', 'Лопата в землю воткнута — работа на сегодня закончена.'],
  ]);
  doc.text('Лопата воткнута в землю — ', run('копать больше не нужно ни на одной грядке', { bold: true }), '. Даже маленькой тяпкой с короткой ручкой.');
  block(doc, 'question', [
    ['Вопрос', 'Вы закончили перекопку. Можно ещё раз пройтись лопатой?'],
    ['Варианты ответа', answers([0, '[ ] Да {#a1}'], [0, '[x] Нет {#a2}'])],
    ['Почему так', 'Нет. Пока почва не просохла, копать нельзя.'],
  ]);
}

function flankSlide(doc, picture) {
  doc.heading(2, 'Чем рыхлить грядку? {#P1-flank}');
  block(doc, 'scene garden-tools/P1-flank', [['Pictures', [picture('tool-down-flank-v2.png', 'Садовник: грабли лежат зубьями вниз, вид сбоку')]]]);
  const options = answers([0, '[ ] Слева {#left}'], [0, '☑ В центре {#straight}'], [0, '[x] Справа {#right}'], [0, '[ ] Пересадка {#uturn}'], [0, '[ ] Сажать нельзя {#none}']);
  block(doc, 'question directions', [
    ['почему так', 'Можно в центре и справа. Слева грядка затенена, а рассада любит свет.'],
    ['Вопрос', 'Вы сажаете рассаду. Посмотрите на рисунок и отметьте все места, которые подходят для этой культуры.'],
    ['options', options],
  ]);
}

function tramSlide(doc, picture) {
  doc.heading(2, 'А если это теплица? {#T-others}');
  block(doc, 'scene garden-tools/T-others', [
    ['Подписи', ['Лейка опущена', 'Шланг вперёд, вид с левой стены']],
    ['Картинки', [picture('tool-down-flank-v2.png', 'Садовник: лейка опущена, вид сбоку'), picture('tool-forward-left-v2.png', 'Садовник: шланг направлен вперёд, вид от левой стены')]],
  ]);
  block(doc, 'note', [
    ['Заголовок', 'Лейка поднята или опущена'],
    ['Текст', [paragraph(['В теплице поливать можно ', run('только у корней', { bold: true }), '.'])]],
  ]);
  block(doc, 'question', [
    ['Вопрос', 'Шланг направлен вперёд. Куст растёт у левой стены теплицы. Куда лить воду?'],
    ['Варианты ответа', answers([0, '[ ] Во все стороны, как на открытой грядке {#a1}'], [0, '[x] Только к корням {#a2}'])],
    ['Почему так', 'Только к корням. Полив во все стороны здесь относится к открытому грунту.'],
  ]);
}

function cycleSlide(doc, picture) {
  doc.heading(2, 'Сухая, влажная и мокрая почва {#T1-cycle}');
  const items = [
    [run('Сухая, в том числе потрескавшаяся', { bold: true }), ' — полив необходим. Берите лейку сразу после рассвета.'],
    [run('Влажная и тёмная', { bold: true }), ' — вода ещё есть, но ', run('поливать пока не нужно', { bold: true }), '.'],
    [run('Мокрая, в том числе блестящая', { bold: true }), ' — полив вредит. Если вода стоит, скоро начнётся гниение корней.'],
  ];
  block(doc, 'pairs signal:dry-cracked,damp,wet-shiny', [
    ['Пункты', items.map((parts) => bulletParagraph(parts))],
    ['Картинки, по порядку пунктов', [
      picture('plant-watering--T1-cycle-1.png', 'Грядка: почва сухая, она может трескаться.'),
      picture('plant-watering--T1-cycle-2.png', 'Грядка: почва влажная и тёмная.'),
      picture('plant-watering--T1-cycle-3.png', 'Грядка: почва мокрая, на ней блестит вода.'),
    ]],
  ]);
  block(doc, 'takeaway', [['Текст', 'Даже если верхний слой высох, сначала проверьте глубину пальцем. После хорошего полива земля темнеет, затем постепенно светлеет.']]);
}

function multipleSlide(doc, picture) {
  doc.heading(2, 'Какие признаки требуют полива? {#P-multiple}');
  block(doc, 'question multiple', [
    ['Условие', 'Речь идёт о комнатных растениях в горшках.'],
    ['Картинки вариантов, по порядку', [picture('plant-watering--T1-cycle-1.png', 'Грядка: почва сухая, она может трескаться.'), paragraph(['Сухая'])]],
    ['Варианты ответа', answers([0, '[x] Сухая {#a1}'], [0, '[x] Рыхлая {#a2}'], [0, '[ ] Мокрая {#a3}'], [1, 'Мокрая почва в поливе не нуждается.'])],
    ['Почему так', 'Полив нужен при сухой и рыхлой почве. Рыхлая — с оговоркой для тех, кто легко переносит пересушку.'],
  ]);
  block(doc, 'scene plant-watering/label:label', [
    ['Рисунок (данные)', [bulletParagraph([run('labels codes=5.21,5.22', { mono: true })])]],
    ['Подписи', [paragraph([run('label:5.21', { mono: true }), ' Полив по четвергам: не больше литра'])]],
  ]);
}
