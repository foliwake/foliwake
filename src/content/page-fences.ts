// Component fences of one page (page.ts): the YAML of a ```component fence parsed and validated,
// its headings, Markdown fields and images checked, and its HTML prepared for rendering.

import type { Root } from 'mdast';
import { nodeOffset, parseYaml, type ParsedYaml, type SourcePosition } from '@foliwake/release-formats/yaml';
import { makeDiagnostic } from './diagnostics.js';
import { checkMarkdownField, scalarOffset } from './markdown-field.js';
import { componentHast } from './render.js';
import { type ComponentPayload, knownComponentName, validateComponent } from './schemas.js';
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
  const componentPosition = (offset: number): SourcePosition => (node.value === '' ? fence : parsed.position(offset));
  for (const issue of validated.diagnostics) {
    diagnostics.push(
      makeDiagnostic({
        code: issue.code,
        file,
        ...componentPosition(issue.offset),
        component: validated.name,
        field: issue.field,
        message: issue.message,
        fix: issue.fix,
      }),
    );
  }
  if (!validated.name) return;
  const name = validated.name;

  fenceHeadings(validated, parsed, fence, headings);
  const { markdown, markdownOk } = checkFenceMarkdown(facts, validated, parsed, node.value);
  const { images, imagesOk } = await checkFenceImages(facts, validated, parsed, fence);
  if (name === 'question') {
    prepareFenceQuestion(facts, task, validated, parsed, fence);
    return;
  }
  if (validated.diagnostics.length === 0 && imagesOk && markdownOk) {
    // No diagnostics: every field passed its check, so the value is the full payload of `name`.
    const component = { name, value: validated.value } as Exclude<ComponentPayload, { name: 'question' }>;
    task.render = () => componentHast(component, images, markdown);
  }
}

function fenceHeadings(
  validated: NamedValidation,
  parsed: ParsedYaml,
  fence: SourcePosition,
  headings: HeadingMark[],
): void {
  // Component h2s take part in the heading sequence (§3.2): the hero and
  // accordion `title`, and every lesson step title (§4.5).
  const titleNode = validated.nodes.get('title');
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
    if (checked.issues.length > 0) markdownOk = false;
    for (const { refusedAsset, position } of checked.issues) {
      if (refusedAsset !== undefined) index.refusedAssets.push({ reference: refusedAsset, ...at(position) });
    }
    for (const issue of [...checked.issues, ...checked.warnings]) {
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
