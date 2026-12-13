// Component fences of one page (page.ts): the YAML of a ```component fence parsed and validated,
// its headings, Markdown fields and images checked, and its HTML prepared for rendering.

import type { Root } from 'mdast';
import type { DescribedImage } from '../media/index.js';
import { nodeOffset, parseYaml, type ParsedYaml, type SourcePosition } from '@foliwake/release-formats/yaml';
import { makeDiagnostic } from './diagnostics.js';
import { checkMarkdownField, scalarOffset } from './markdown-field.js';
import { componentHast } from './render.js';
import { embedHast, embedOf, noteEmbedOrigin } from './embed-html.js';
import { type ScalarFieldSpec, schemaFor } from './component-schemas.js';
import {
  type ComponentPayload,
  type EmbedFencePayload,
  type FenceComponentName,
  knownComponentName,
  validateComponent,
} from './schemas.js';
import type { HeadingMark } from './page-headings.js';
import { type PageTask, startOf } from './page-walk.js';
import { type PageTaskFacts, checkFenceImages } from './page-images.js';
import { type NamedValidation, prepareFenceQuestion } from './page-questions.js';

export async function prepareFenceTask(
  facts: PageTaskFacts,
  task: Extract<PageTask, { kind: 'component' }>,
): Promise<void> {
  const { file, diagnostics, components, headings } = facts;
  // Component fence: YAML starts on the line after the opening fence.
  const { node } = task;
  const fence = startOf(node);
  const parsed = parseYaml(node.value, { line: fence.line + 1, column: 1 });
  const known = knownComponentName(parsed.contents);
  if (known && !components.includes(known)) components.push(known);
  if (parsed.issues.length > 0) {
    for (const issue of parsed.issues) {
      diagnostics.push(makeDiagnostic({ ...issue, file, component: known }));
    }
    return;
  }
  const validated = validateComponent(parsed.contents, parsed.sourceOf);
  reportValidation(facts, validated, parsed, task);
  if (!validated.name) return;
  const name = validated.name;

  fenceHeadings(validated, parsed, fence, headings);
  const { markdown, markdownOk } = checkFenceMarkdown(facts, validated, parsed, node.value);
  const { images, imagesOk } = await checkFenceImages(facts, validated, parsed);
  if (name === 'question') {
    prepareFenceQuestion(facts, task, validated, parsed, fence);
    return;
  }
  if (validated.diagnostics.length === 0 && imagesOk && markdownOk) {
    // No diagnostics: every field passed its check, so the value is the full payload of `name`.
    if (name === 'embed') {
      prepareEmbed(facts, task, validated.value as EmbedFencePayload, images);
      return;
    }
    const component = { name, value: validated.value } as Exclude<ComponentPayload, { name: 'question' | 'embed' }>;
    task.render = () => componentHast(component, images, markdown);
  }
}

// The validator's issues as page diagnostics, at their YAML positions (an empty fence: the fence line).
function reportValidation(
  { file, diagnostics }: PageTaskFacts,
  validated: NamedValidation | ReturnType<typeof validateComponent>,
  parsed: ParsedYaml,
  { node }: Extract<PageTask, { kind: 'component' }>,
): void {
  const fence = startOf(node);
  const at = (offset: number): SourcePosition => (node.value === '' ? fence : parsed.position(offset));
  for (const issue of validated.diagnostics) {
    const { code, field, message, fix } = issue;
    diagnostics.push(
      makeDiagnostic({ code, file, ...at(issue.offset), component: validated.name, field, message, fix }),
    );
  }
}

// An embed (§4.9) without problems: its player origin goes on the page (the live CSP), its link is rendered.
function prepareEmbed(
  facts: PageTaskFacts,
  task: Extract<PageTask, { kind: 'component' }>,
  value: EmbedFencePayload,
  images: ReadonlyMap<string, DescribedImage>,
): void {
  noteEmbedOrigin(facts.result, embedOf(value));
  const poster = value.poster === undefined ? undefined : images.get('poster');
  task.render = () => embedHast(value, poster);
}

// Whether a component's `title` is one of the page's h2 headings (hero, accordion, lesson steps); an embed's is not.
function titleIsHeading(name: FenceComponentName | null): boolean {
  if (name === null) return false;
  const spec = schemaFor(name).fields.title as ScalarFieldSpec | undefined;
  return spec?.heading === 2;
}

function fenceHeadings(
  validated: NamedValidation,
  parsed: ParsedYaml,
  fence: SourcePosition,
  headings: HeadingMark[],
): void {
  // Component h2s take part in the heading sequence (§3.2): the hero and
  // accordion `title`, and every lesson step title (§4.5).
  const titleNode = titleIsHeading(validated.name) ? validated.nodes.get('title') : undefined;
  if (validated.name === 'hero' || titleNode) {
    headings.push({ level: 2, ...(titleNode ? parsed.position(nodeOffset(titleNode)) : fence) });
  }
  if (validated.name === 'lesson') {
    for (const [field, fieldNode] of validated.nodes) {
      if (/^steps\[\d+\]\.title$/.test(field)) headings.push({ level: 2, ...parsed.position(nodeOffset(fieldNode)) });
    }
  }
}

function checkFenceMarkdown(
  { file, index, diagnostics }: PageTaskFacts,
  validated: NamedValidation,
  parsed: ParsedYaml,
  fenceText: string,
): { markdown: Map<string, Root>; markdownOk: boolean } {
  // Markdown string fields (lesson `body`, §4.5): checked here, rendered with the component.
  const markdown = new Map<string, Root>();
  let markdownOk = true;
  for (const item of validated.markdown) {
    const checked = checkMarkdownField(item.value);
    const at = (inner: SourcePosition): SourcePosition =>
      parsed.position(scalarOffset(fenceText, item.node, item.keyNode, inner));
    for (const issue of checked.issues) {
      markdownOk = false;
      diagnostics.push(
        makeDiagnostic({
          code: issue.code,
          file,
          ...at(issue.position),
          component: validated.name,
          field: item.field,
          message: issue.message,
          fix: issue.fix,
        }),
      );
    }
    for (const link of checked.links)
      index.links.push({ pathname: link.pathname, url: link.url, ...at(link.position) });
    markdown.set(item.field, checked.root);
  }
  return { markdown, markdownOk };
}
