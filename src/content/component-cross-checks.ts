import { parseEmbedUrl } from '@foliwake/release-formats/embeds';
import { nodeOffset } from '@foliwake/release-formats/yaml';
import type { ComponentSchema, FieldOwner } from './component-schemas.js';
import type { FenceComponentName, ValidatedValue } from './component-payloads.js';
import type { ValidatorContext } from './component-validator-support.js';

// Checks across fields, after the per-field walk: unique
// step and question IDs in the lesson, unique option IDs in their question,
// and a `correct` value that names one of the question's options. Only values
// that passed the field checks take part.
function reportDuplicates(
  ctx: ValidatorContext,
  owner: FieldOwner,
  entries: ReadonlyArray<{ id: string | undefined; field: string }>,
  noun: string,
  scope: string,
): void {
  const seen = new Map<string, string>();
  for (const { id, field } of entries) {
    if (id === undefined) continue;
    if (seen.has(id)) {
      ctx.report(
        'COMPONENT_ID_DUPLICATE',
        nodeOffset(ctx.nodes.get(field)),
        field,
        `${noun} ID ${JSON.stringify(id)} is already used by ${seen.get(id)} in this ${scope}.`,
        `Give each ${noun.toLowerCase()} in the ${scope} its own \`id\`. Keep source IDs exactly as they are in the source.`,
        owner,
      );
    } else {
      seen.set(id, field.replace(/\.id$/, ''));
    }
  }
}

// The lesson value as validateMapping leaves it: any field may be missing.
type LessonDraft = {
  steps?: Array<
    | { id?: string; question?: { id?: string; options?: Array<{ id?: string } | undefined>; correct?: string } }
    | undefined
  >;
};

function checkLesson(validated: ValidatedValue, ctx: ValidatorContext, schema: ComponentSchema): void {
  // validateMapping over the lesson schema: only fields of that shape that passed
  const value = validated as LessonDraft;
  const steps = Array.isArray(value.steps) ? value.steps : [];
  reportDuplicates(
    ctx,
    schema,
    steps.map((step, i) => ({ id: step?.id, field: `steps[${i}].id` })),
    'Step',
    'lesson',
  );
  const questions: Array<{ id: string | undefined; field: string }> = [];
  steps.forEach((step, i) => {
    const question = step?.question;
    if (!question) return;
    const prefix = `steps[${i}].question`;
    questions.push({ id: question.id, field: `${prefix}.id` });
    if (!Array.isArray(question.options)) return;
    const options = question.options.map((option, j) => ({ id: option?.id, field: `${prefix}.options[${j}].id` }));
    reportDuplicates(ctx, schema, options, 'Option', 'question');
    // Every option must be valid to know the complete set of IDs.
    if (question.correct === undefined || options.some((option) => option.id === undefined)) return;
    const ids = options.map((option) => option.id);
    if (!ids.includes(question.correct)) {
      ctx.report(
        'COMPONENT_REFERENCE_UNKNOWN',
        nodeOffset(ctx.nodes.get(`${prefix}.correct`)),
        `${prefix}.correct`,
        `Correct answer ${JSON.stringify(question.correct)} is not one of this question's options.`,
        `Use the \`id\` of the correct option: ${ids.join(', ')}.`,
        schema,
      );
    }
  });
  reportDuplicates(ctx, schema, questions, 'Question', 'lesson');
}

// The fence question as validateMapping leaves it: any field may be missing.
type QuestionDraft = { select?: string; options?: Array<{ id?: string }>; correct?: string[] };

// Fence `question` (§4.6): every `correct` ID names an option; `single` has
// exactly one, `multiple` at least one (an empty list is COMPONENT_FIELD_EMPTY).
// Option IDs are unique by construction (YAML_DUPLICATE_KEY).
function checkQuestion(validated: ValidatedValue, ctx: ValidatorContext, schema: ComponentSchema): void {
  // validateMapping over the question schema: only fields of that shape that passed
  const value = validated as QuestionDraft;
  if (!Array.isArray(value.correct)) return;
  const at = nodeOffset(ctx.nodes.get('correct'));
  if (Array.isArray(value.options)) {
    const ids = value.options.map((option) => option.id);
    const unknown = value.correct.filter((id) => !ids.includes(id));
    if (unknown.length > 0) {
      ctx.report(
        'COMPONENT_REFERENCE_UNKNOWN',
        at,
        'correct',
        `Correct answer${unknown.length > 1 ? 's' : ''} ${unknown.map((id) => JSON.stringify(id)).join(', ')} ${unknown.length > 1 ? 'are' : 'is'} not among this question's options.`,
        `Use option IDs from \`options\`: ${ids.join(', ')}.`,
        schema,
      );
      return;
    }
  }
  if (value.select === 'single' && value.correct.length > 1) {
    ctx.report(
      'COMPONENT_QUESTION_CORRECT_MULTIPLE',
      at,
      'correct',
      `A single-answer question needs exactly one correct option; ${value.correct.length} are listed (${value.correct.join(', ')}).`,
      'Keep one option ID in `correct`, or set `select: multiple`.',
      schema,
    );
  }
}

// `embed` (§4.9): the address names one video of a listed service (release-formats embeds.ts).
// An unknown service is COMPONENT_EMBED_PROVIDER, an address the service does not use COMPONENT_EMBED_URL.
function checkEmbed(validated: ValidatedValue, ctx: ValidatorContext, schema: ComponentSchema): void {
  const url = validated.url;
  if (typeof url !== 'string') return;
  const parsed = parseEmbedUrl(url);
  if (parsed.ok) return;
  ctx.report(parsed.code, nodeOffset(ctx.nodes.get('url')), 'url', parsed.message, parsed.fix, schema);
}

export const CROSS_CHECKS: Readonly<
  Partial<Record<FenceComponentName, (value: ValidatedValue, ctx: ValidatorContext, schema: ComponentSchema) => void>>
> = Object.freeze({ lesson: checkLesson, question: checkQuestion, embed: checkEmbed });
