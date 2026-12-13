// mdast → hast → sanitized HTML (§1, §4, §6).

import type { Element, ElementContent, Nodes as HastNodes, Properties, Root as HastRoot, RootContent as HastRootContent, Text } from 'hast';
import type { Code, Image, Link, Root as MdastRoot, Table } from 'mdast';
import { unified } from 'unified';
import remarkRehype, { type Options as RemarkRehypeOptions } from 'remark-rehype';
import rehypeSanitize, { type Options as SanitizeSchema } from 'rehype-sanitize';
import { toHtml } from 'hast-util-to-html';
import { CODE_LANG_PATTERN } from '@foliwake/release-formats/constants';
import {
  OPTION_ID_PATTERN,
  type ComponentPayload,
  type LessonOptionPayload,
  type LessonQuestionPayload,
  type QuestionFencePayload,
} from './schemas.js';
import { checkLinkUrl } from './urls.js';
import { IMAGE_SIZES, type DescribedImage } from '../media/index.js';
import type { ImageLoading } from '../media/resize.js';
import type { QuestionPayload } from './blocks.js';
import type { PageSectionNode } from './sections.js';
import { tableHast } from './tables.js';
import { referenceHast, withReferenceAllowances } from './reference-html.js';
import { applyImageLoading } from './image-loading.js';
import { dataLinkProperties, withDataAllowances } from './data-link-html.js';
import type { ReferenceNode } from './reference-resolve.js';
import { BLOCK_ROOT_TAG, SANITIZE_SCHEMA, SECTION_NAMES } from './sanitize-schema.js';

export { BLOCK_ROOT_TAG, SANITIZE_SCHEMA };

// mdast-util-to-hast's handler state, as remark-rehype exposes it.
type ToHastHandler = NonNullable<NonNullable<RemarkRehypeOptions['handlers']>['code']>;
type ToHastState = Parameters<ToHastHandler>[0];

/** A component fence after page.ts prepared it: its hast replaces the code block. */
export interface ComponentFenceNode {
  type: 'componentFence';
  data: { hast: Element };
}

const element = (tagName: string, properties: Properties, children: ElementContent[]): Element => ({ type: 'element', tagName, properties, children });
const text = (value: string): Text => ({ type: 'text', value });

// Block children separated by newlines, like mdast-util-to-hast does.
function block(children: readonly ElementContent[]): ElementContent[] {
  const out: ElementContent[] = [text('\n')];
  for (const child of children) out.push(child, text('\n'));
  return out;
}

function blockRootFor(name: string, children: readonly ElementContent[]): Element {
  return element(BLOCK_ROOT_TAG, { dataComponent: name, className: [name] }, block(children));
}

/**
 * Image properties in the fixed attribute order (decisions §2):
 * [data-field] src srcset sizes width height alt. `src` is the largest
 * variant; width/height are the oriented original dimensions.
 */
export function imageProperties(description: DescribedImage, alt: string, dataField?: string): Properties {
  const properties: Properties = {};
  if (dataField !== undefined) properties.dataField = dataField;
  properties.src = description.src;
  properties.srcSet = description.srcset.map((variant) => `${variant.url} ${variant.width}w`).join(', ');
  properties.sizes = IMAGE_SIZES;
  properties.width = description.width;
  properties.height = description.height;
  properties.alt = alt;
  return properties;
}

// Fixed text the generator adds to a lesson question for readers without
// JavaScript (pilot: Russian only; see content-components.md §4.5).
export const LESSON_TEXT = Object.freeze({
  explanation: 'Ответ и пояснения',
  correctAnswer: 'Верный ответ: ',
});

// The media description of a component image field (page.ts maps every one before rendering).
function describedImage(images: ReadonlyMap<string, DescribedImage>, field: string): DescribedImage {
  const description = images.get(field);
  if (!description) throw new Error('Generator bug: unmapped image reached the renderer');
  return description;
}

function lessonQuestionHast(question: LessonQuestionPayload): Element {
  const fields = [element('legend', { dataField: 'prompt' }, [text(question.prompt)])];
  if (question.setup !== undefined) fields.push(element('p', { dataField: 'setup' }, [text(question.setup)]));
  const options = question.options.map((option) =>
    element('label', { dataItem: true, dataOptionId: option.id }, [
      element('input', { type: 'radio', name: 'answer', value: option.id }, []),
      text(' '),
      element('span', { dataField: 'text' }, [text(option.text)]),
    ]),
  );
  fields.push(element('div', { dataField: 'options' }, block(options)));

  const correct = question.options.find((option) => option.id === question.correct);
  if (!correct) throw new Error('Generator bug: a lesson question without its correct option reached the renderer');
  const explanation = [
    element('summary', {}, [text(LESSON_TEXT.explanation)]),
    element('p', { dataField: 'answer' }, [text(LESSON_TEXT.correctAnswer), element('strong', {}, [text(correct.text)])]),
    element('p', { dataField: 'feedback' }, [text(question.feedback)]),
  ];
  const explained = question.options.filter((option): option is LessonOptionPayload & { feedback: string } => option.feedback !== undefined);
  if (explained.length > 0) {
    const pairs = explained.flatMap((option) => [
      element('dt', { dataOptionId: option.id }, [text(option.text)]),
      element('dd', {}, [text(option.feedback)]),
    ]);
    explanation.push(element('dl', { dataField: 'option-feedback' }, block(pairs)));
  }
  return element('form', { dataField: 'question', dataQuestionId: question.id, dataCorrect: question.correct, method: 'dialog' }, block([
    element('fieldset', {}, block(fields)),
    element('details', { dataField: 'explanation' }, block(explanation)),
  ]));
}

/**
 * Fixed text of a standalone question for readers without JavaScript, by
 * language (markdown-authoring-plan.md §11). The page `lang` selects it, else
 * the shell's language; any other language is a content error (page.ts).
 * `correctAnswers` is the prefix for a fence question with several correct
 * options (§4.6); the `:::question` block never uses it.
 *
 * `ka`: fallback text for Georgian pages, PENDING
 * NATIVE-SPEAKER REVIEW — written without a native speaker; replace the three
 * strings once reviewed (content-components.md §4.6, "Generated text").
 */
export const QUESTION_TEXT = Object.freeze({
  ru: Object.freeze({ explanation: 'Ответ и пояснения', correctAnswer: 'Верный ответ: ', correctAnswers: 'Верные ответы: ' }),
  en: Object.freeze({ explanation: 'Answer and explanation', correctAnswer: 'Correct answer: ', correctAnswers: 'Correct answers: ' }),
  ka: Object.freeze({ explanation: 'პასუხი და განმარტება', correctAnswer: 'სწორი პასუხი: ', correctAnswers: 'სწორი პასუხები: ' }),
});
export type QuestionLanguage = keyof typeof QUESTION_TEXT;

/** The question text table for a language tag (primary subtag), or null when unsupported. */
export function questionLanguage(lang: string): QuestionLanguage | null {
  const primary = lang.toLowerCase().split('-')[0];
  return Object.hasOwn(QUESTION_TEXT, primary) ? (primary as QuestionLanguage) : null;
}

/**
 * Standalone question card (`:::question`): complete without JavaScript —
 * labelled radios in a fieldset, the answer and explanation in a native
 * <details>. Option keys 1…n are positional, not durable identities.
 */
export function questionHast(value: QuestionPayload, image: DescribedImage | undefined, language: QuestionLanguage): Element {
  const strings = QUESTION_TEXT[language];
  const fields: ElementContent[] = [element('legend', { dataField: 'prompt' }, [text(value.prompt)])];
  if (value.setup !== undefined) fields.push(element('p', { dataField: 'setup' }, [text(value.setup)]));
  if (value.image !== undefined) {
    if (!image) throw new Error('Generator bug: unmapped image reached the renderer');
    fields.push(element('img', imageProperties(image, value.image.alt, 'image'), []));
  }
  const options = value.options.map((option, index) =>
    element('label', { dataItem: true, dataOptionId: String(index + 1) }, [
      element('input', { type: 'radio', name: 'answer', value: String(index + 1) }, []),
      text(' '),
      element('span', { dataField: 'text' }, [text(option.text)]),
    ]),
  );
  fields.push(element('div', { dataField: 'options' }, block(options)));
  const correct = value.options[value.correct];
  if (!correct) throw new Error('Generator bug: a question without its correct option reached the renderer');
  const explanation = [
    element('summary', {}, [text(strings.explanation)]),
    element('p', { dataField: 'answer' }, [text(strings.correctAnswer), element('strong', {}, [text(correct.text)])]),
    element('p', { dataField: 'feedback' }, [text(value.feedback)]),
  ];
  return blockRootFor('question', [
    element('form', { dataField: 'question', dataCorrect: String(value.correct + 1), method: 'dialog' }, block([
      element('fieldset', {}, block(fields)),
      element('details', { dataField: 'explanation' }, block(explanation)),
    ])),
  ]);
}

/**
 * Fence question (`name: question`, content-components.md §4.6): the same
 * HTML family as the `:::question` card — section > form > fieldset with the
 * prompt and options, then the native <details> with the answer line and the
 * explanation — with the stable identities as attributes: `data-question-id`,
 * `data-select` and `data-version` on the section, the authored option IDs as
 * `data-option-id` and input values, and `data-correct` as the space-separated
 * correct option IDs. `multiple` uses checkboxes. Learning material: the
 * answers are in the HTML by design (not a secure exam).
 */
export function questionFenceHast(value: QuestionFencePayload, language: QuestionLanguage): Element {
  const strings = QUESTION_TEXT[language];
  const type = value.select === 'multiple' ? 'checkbox' : 'radio';
  const options = value.options.map((option) =>
    element('label', { dataItem: true, dataOptionId: option.id }, [
      element('input', { type, name: 'answer', value: option.id }, []),
      text(' '),
      element('span', { dataField: 'text' }, [text(option.text)]),
    ]),
  );
  const fields: ElementContent[] = [
    element('legend', { dataField: 'prompt' }, [text(value.prompt)]),
    element('div', { dataField: 'options' }, block(options)),
  ];
  const correct = value.correct.map((id) => value.options.find((option) => option.id === id));
  if (correct.length === 0 || correct.some((option) => option === undefined)) throw new Error('Generator bug: a question without its correct options reached the renderer');
  if (value.select === 'single' && correct.length !== 1) throw new Error('Generator bug: a single-answer question with several correct options reached the renderer');
  const answer: ElementContent[] = [text(correct.length > 1 ? strings.correctAnswers : strings.correctAnswer)];
  correct.forEach((option, index) => {
    if (index > 0) answer.push(text(', '));
    answer.push(element('strong', {}, [text(option?.text ?? '')]));
  });
  const explanation = [
    element('summary', {}, [text(strings.explanation)]),
    element('p', { dataField: 'answer' }, answer),
    element('p', { dataField: 'feedback' }, [text(value.explanation)]),
  ];
  return element(BLOCK_ROOT_TAG, { dataComponent: 'question', className: ['question'], dataQuestionId: value.id, dataSelect: value.select, dataVersion: value.version }, block([
    element('form', { dataField: 'question', dataCorrect: value.correct.join(' '), method: 'dialog' }, block([
      element('fieldset', {}, block(fields)),
      element('details', { dataField: 'explanation' }, block(explanation)),
    ])),
  ]));
}

/**
 * Component hast from validated values (`component`: name and payload). `images` maps an image field
 * (`image.src`) to its media description; `markdown` maps a Markdown field
 * (`steps[0].body`) to its checked mdast root. Absent optional fields emit no element.
 */
export function componentHast(
  component: Exclude<ComponentPayload, { name: 'question' | 'embed' }>,
  images: ReadonlyMap<string, DescribedImage>,
  markdown: ReadonlyMap<string, MdastRoot> = new Map(),
): Element {
  const { name, value } = component;
  if (name === 'hero') {
    const children = [element('h2', { dataField: 'title' }, [text(value.title)])];
    if (value.description !== undefined) children.push(element('p', { dataField: 'description' }, [text(value.description)]));
    if (value.image !== undefined) {
      children.push(element('img', imageProperties(describedImage(images, 'image.src'), value.image.alt, 'image'), []));
    }
    return blockRootFor('hero', children);
  }
  if (name === 'accordion') {
    const children: Element[] = [];
    if (value.title !== undefined) children.push(element('h2', { dataField: 'title' }, [text(value.title)]));
    const items = value.items.map((item) =>
      element('details', { dataItem: true }, block([
        element('summary', { dataField: 'title' }, [text(item.title)]),
        element('p', { dataField: 'answer' }, [text(item.answer)]),
      ])),
    );
    children.push(element('div', { dataField: 'items' }, block(items)));
    return blockRootFor('accordion', children);
  }
  if (name === 'lesson') {
    const steps = value.steps.map((step, index) => {
      const field = `steps[${index}]`;
      const children = [
        element('h2', { dataField: 'title' }, [text(step.title)]),
        element('div', { dataField: 'body' }, markdownChildren(markdown.get(`${field}.body`))),
      ];
      if (step.image !== undefined) {
        children.push(element('img', imageProperties(describedImage(images, `${field}.image.src`), step.image.alt, 'image'), []));
      }
      if (step.question !== undefined) children.push(lessonQuestionHast(step.question));
      return element('li', { dataItem: true, dataStepId: step.id }, block(children));
    });
    return element(BLOCK_ROOT_TAG, { dataComponent: 'lesson', className: ['lesson'], dataLessonId: value.lessonId }, block([
      element('ol', { dataField: 'steps' }, block(steps)),
    ]));
  }
  const unknownName: string = name; // never for a known component
  throw new Error(`No renderer for component ${unknownName}`);
}

const handlers = {
  yaml() {
    return undefined;
  },
  html() {
    return undefined;
  },
  componentFence(state: ToHastState, node: ComponentFenceNode): Element {
    return node.data.hast;
  },
  pageSection(state: ToHastState, node: PageSectionNode): Element {
    const children = state.all(node as unknown as Parameters<ToHastState['all']>[0]);
    return element('section', node.data.properties, state.wrap(children, true));
  },
  code(state: ToHastState, node: Code): Element {
    const value = node.value ? `${node.value}\n` : '';
    const properties: Properties = {};
    if (node.lang && CODE_LANG_PATTERN.test(node.lang)) properties.className = [`language-${node.lang}`];
    const result = element('pre', {}, [element('code', properties, [text(value)])]);
    state.patch(node, result);
    return result;
  },
  link(state: ToHastState, node: Link): Element {
    const checked = checkLinkUrl(node.url);
    if (!checked.ok) throw new Error('Generator bug: unsafe link reached the renderer');
    const properties: Properties = { href: checked.href };
    if (node.title !== null && node.title !== undefined) properties.title = node.title;
    Object.assign(properties, dataLinkProperties(node));
    const result = element('a', properties, state.all(node));
    state.patch(node, result);
    return result;
  },
  // Inline references (reference-resolve.ts): <img>, <a>/<span> or the unknown <code>.
  reference(state: ToHastState, node: ReferenceNode): Element {
    const result = referenceHast(node, () => state.all(node as unknown as Parameters<ToHastState['all']>[0]));
    state.patch(node as unknown as Parameters<ToHastState['patch']>[0], result);
    return result;
  },
  table(state: ToHastState, node: Table): Element {
    const result = tableHast(node, (cell) => state.all(cell));
    state.patch(node, result);
    return result;
  },
  image(state: ToHastState, node: Image): Element {
    const description: unknown = node.data && 'imageDescription' in node.data ? node.data.imageDescription : undefined;
    if (!isDescribedImage(description)) throw new Error('Generator bug: unmapped image reached the renderer');
    const result = element('img', imageProperties(description, node.alt ?? ''), []);
    state.patch(node, result);
    return result;
  },
};

// page.ts sets `imageDescription` only to a successful media description.
function isDescribedImage(value: unknown): value is DescribedImage {
  return typeof value === 'object' && value !== null && 'ok' in value && value.ok === true;
}

function isElementContent(node: HastRootContent): node is ElementContent {
  return node.type !== 'doctype';
}

const toHastProcessor = unified().use(remarkRehype, { allowDangerousHtml: false, handlers }).freeze();

const projectSanitizer = unified().use(rehypeSanitize, SANITIZE_SCHEMA).freeze();

/**
 * What one page's sanitizer depends on, beyond its block names. `sectionAttributes`: the `data-section-*` names a `blocks-v3` page uses.
 * `imageLoading`: the site setting `media.loading` (src/media/resize.ts); absent: `lazy`.
 */
export interface RenderOptions {
  dialect?: string | null;
  sectionAttributes?: readonly string[];
  imageLoading?: ImageLoading;
  /** The reference kinds the page uses (reference-resolve.ts): their classes and `data-ref` are allowed. */
  referenceKinds?: readonly string[];
  /** The page links data files (page-data.ts): their `type` and `data-file` are allowed. */
  dataLinks?: boolean;
}

export { applyImageLoading };

// Validated section properties, on the wrapper only. Values are literal text, escaped when
// serialized, so the attribute names are the allow-list.
function sectionAllowances(sectionAttributes: readonly string[]): Array<string | [string, RegExp]> {
  return ['data-section', ['id', OPTION_ID_PATTERN], ...sectionAttributes];
}

// Site blocks (`blocks-v2`): the project schema plus the block names of
// the page's pack and their word attributes. The project schema is never mutated;
// one processor per dialect, set of block names, of section attribute names and of reference kinds.
const SITE_WORD = /^[^\s<>"'`]{1,128}$/;
type AttributeRules = NonNullable<SanitizeSchema['attributes']>;
const siteProcessors = new Map<string, ReturnType<typeof unified>>();
function siteSanitizer(
  names: readonly string[],
  { dialect = null, sectionAttributes = [], referenceKinds = [], dataLinks = false }: RenderOptions,
): ReturnType<typeof unified> {
  const sortedWords = (words: readonly string[]) => [...words].sort().join(' ');
  const wordSets = [sortedWords(names), sortedWords(sectionAttributes), sortedWords(referenceKinds)];
  const key = [dialect ?? '', ...wordSets, ...(dataLinks ? ['data'] : [])].join('|');
  let processor = siteProcessors.get(key);
  if (!processor) {
    const all = [...new Set([...SECTION_NAMES, ...names])].sort();
    const base = SANITIZE_SCHEMA;
    const attributes = base.attributes ?? {};
    const fixedRootAllowances = (attributes[BLOCK_ROOT_TAG] ?? []).filter((entry) => !(Array.isArray(entry) && (entry[0] === 'className' || entry[0] === 'dataComponent')));
    const blockRoot: AttributeRules[string] = [['className', ...all], ['dataComponent', ...all], ['dataVariant', SITE_WORD], ['dataArgument', SITE_WORD], ...fixedRootAllowances];
    const wrapper = dialect === 'blocks-v3' ? sectionAllowances(sectionAttributes) : [];
    const rootAttributes: AttributeRules = { [BLOCK_ROOT_TAG]: blockRoot, section: wrapper };
    // Heading anchors (`{#id}`, page.ts headingAnchors): validated IDs on headings only.
    const headingId = ['id', OPTION_ID_PATTERN] as [string, RegExp];
    const siteAttributes: AttributeRules = {
      ...attributes,
      ...rootAttributes,
      // choices fields (site-blocks.ts): the selection mode, each answer's ID and correctness.
      ul: [['dataSelect', 'single', 'multiple']],
      aside: [['dataFoliwakeProblem', /^(?:BLOCKS_[A-Z_]+|TEMPLATE_BLOCK)$/]],
      li: [...(attributes.li ?? []), ['dataOptionId', OPTION_ID_PATTERN], ['dataCorrect', 'true', 'false']],
      h1: [headingId], h2: [headingId], h3: [headingId], h4: [headingId], h5: [headingId], h6: [headingId],
    };
    const schema: SanitizeSchema = {
      ...base,
      // image fields (site-blocks.ts): <figure data-field><img><figcaption>; the soft-check problem box (block-problems.ts).
      tagNames: [...(base.tagNames ?? []), 'figure', 'figcaption', 'aside'],
      // inline references (reference-html.ts): their classes and data-ref, only for the kinds the page uses.
      attributes: withDataAllowances(withReferenceAllowances(siteAttributes, referenceKinds), dataLinks),
    };
    processor = unified().use(rehypeSanitize, schema).freeze() as unknown as ReturnType<typeof unified>;
    siteProcessors.set(key, processor);
  }
  return processor;
}

// Block children of a checked Markdown field (paragraphs, lists, emphasis,
// links, line breaks only; page.ts rejects everything else).
function markdownChildren(root: MdastRoot | undefined): ElementContent[] {
  if (!root) throw new Error('Generator bug: unchecked Markdown field reached the renderer');
  const children = toHastProcessor.runSync(structuredClone(root)).children;
  if (!children.every(isElementContent)) throw new Error('Generator bug: a doctype in a Markdown field'); // mdast has no doctype
  return children;
}

/** Generator hast before the sanitizer (exported for tests). */
export function mdastToHast(mdast: MdastRoot): HastRoot {
  return toHastProcessor.runSync(mdast);
}

/** Runs the project sanitizer over a hast tree. */
export function sanitizeHast(hast: HastRoot): HastRoot {
  return projectSanitizer.runSync(structuredClone(hast));
}

export function serializeHast(hast: HastNodes): string {
  return toHtml(hast);
}

/**
 * Throws when an `<a>` has an `<a>` ancestor (content-components.md §5.1,
 * CONTENT_LINK_NESTED). page.ts and the Markdown-field check reject nested
 * links before rendering, and the one component link (the `embed` link) holds
 * no author Markdown, so this is a generator bug if it fires. The sanitizer does not remove nested links.
 */
export function assertNoNestedLinks(node: HastNodes, insideLink = false): void {
  const isLink = node.type === 'element' && node.tagName === 'a';
  if (isLink && insideLink) throw new Error('Generator bug: a link inside a link reached the renderer');
  if (!('children' in node)) return;
  for (const child of node.children) assertNoNestedLinks(child, insideLink || isLink);
}

/**
 * Renders the prepared mdast body. The sanitizer runs last as defense in
 * depth; if it changes anything, that is a generator bug and we throw.
 * Nested links are asserted absent first (component output included).
 */
export function renderBody(mdast: MdastRoot, siteBlockNames: readonly string[] = [], sitePage = false, options: RenderOptions = {}): string {
  const hast = mdastToHast(mdast);
  assertNoNestedLinks(hast);
  applyImageLoading(hast, options.imageLoading);
  const generated = serializeHast(hast);
  // blocks-v2 and blocks-v3 pages (`sitePage`): the site schema even without blocks (heading anchors, sections);
  // so does a page with inline references (the project schema never grows).
  const hasReferences = (options.referenceKinds?.length ?? 0) > 0;
  const usesSiteSchema = siteBlockNames.length > 0 || sitePage || hasReferences || options.dataLinks === true;
  const clean = usesSiteSchema
    ? (siteSanitizer(siteBlockNames, options).runSync(structuredClone(hast)) as HastRoot)
    : sanitizeHast(hast);
  const sanitized = serializeHast(clean);
  if (sanitized !== generated) {
    throw new Error('Generator bug: the sanitizer changed the generated HTML');
  }
  return sanitized;
}
