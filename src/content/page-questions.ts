// Questions of one page (page.ts): the question card's languages, the fence `question` and the
// rule that a question ID is unique on its page.

import { SHELL_LANG } from '@foliwake/release-formats/constants';
import { nodeOffset, type ParsedYaml, type SourcePosition } from '@foliwake/release-formats/yaml';
import { QUESTION_TEXT, questionFenceHast, questionLanguage } from './render.js';
import type { ComponentValidation, QuestionFencePayload } from './schemas.js';
import type { PageTask, Report } from './page-walk.js';
import type { PageTaskFacts } from './page-images.js';

// The question card's languages, for COMPONENT_QUESTION_LANGUAGE (`ru, en, ka`).
const QUESTION_LANGUAGES = Object.keys(QUESTION_TEXT);

export function questionLanguageIssue(lang: string): { message: string; fix: string } {
  return {
    message: `The question card has no text for language ${JSON.stringify(lang)} (supported: ${QUESTION_LANGUAGES.join(', ')}).`,
    fix: `Set the page language in the front matter: ${QUESTION_LANGUAGES.map((l) => `\`lang: ${l}\``)
      .join(', ')
      .replace(/, ([^,]*)$/, ' or $1')}.`,
  };
}

/** A validated fence that names a known component. */
export type NamedValidation = Extract<ComponentValidation, { name: string }>;

export function prepareFenceQuestion(
  { result, report, questionIds }: PageTaskFacts,
  task: Extract<PageTask, { kind: 'component' }>,
  validated: NamedValidation,
  parsed: ParsedYaml,
  fence: SourcePosition,
): void {
  // Fence question (§4.6): fixed no-JS text by page language, as the block;
  // its `id` takes part in the page-level uniqueness check below.
  const idNode = validated.nodes.get('id');
  if (typeof validated.value.id === 'string' && idNode)
    questionIds.push({ id: validated.value.id, position: parsed.position(nodeOffset(idNode)) });
  const language = questionLanguage(result.lang ?? SHELL_LANG);
  if (!language) {
    const issue = questionLanguageIssue(result.lang ?? SHELL_LANG);
    report('COMPONENT_QUESTION_LANGUAGE', fence, issue.message, issue.fix, { component: 'question', field: null });
  } else if (validated.diagnostics.length === 0) {
    const value = validated.value as QuestionFencePayload; // no diagnostics: the full payload
    task.render = () => questionFenceHast(value, language);
  }
}

export function checkQuestionIds(
  questionIds: ReadonlyArray<{ id: string; position: SourcePosition }>,
  report: Report,
): void {
  // A question ID is unique on its page; the same
  // IDs on separate (translated) pages are intended.
  const firstQuestion = new Map<string, SourcePosition>();
  for (const { id, position } of questionIds) {
    const first = firstQuestion.get(id);
    if (!first) {
      firstQuestion.set(id, position);
      continue;
    }
    report(
      'COMPONENT_ID_DUPLICATE',
      position,
      `Question ID ${JSON.stringify(id)} is already used on this page by the question at line ${first.line}, column ${first.column}.`,
      'Give each question on a page its own `id` (in the Google Docs sidebar: "Make this copy independent"). The same ID may appear on a translated copy of the page.',
      { component: 'question', field: 'id' },
    );
  }
}
