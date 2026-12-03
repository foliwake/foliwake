// The validated values the renderer receives for each fence component; schemas.ts
// re-exports them.

// ---- component payloads (the validated values the renderer receives) ----

/** Hero and lesson step `image`. */
export type ImagePayload = { src: string; alt: string };

export type HeroPayload = { title: string; description?: string; image?: ImagePayload };

export type AccordionItemPayload = { title: string; answer: string };
export type AccordionPayload = { title?: string; items: AccordionItemPayload[] };

/** The lesson component (content-components.md §4.5). */
export type LessonOptionPayload = { id: string; text: string; feedback?: string };
export type LessonQuestionPayload = {
  id: string;
  prompt: string;
  setup?: string;
  options: LessonOptionPayload[];
  correct: string;
  feedback: string;
};
export type LessonStepPayload = {
  id: string;
  title: string;
  body: string;
  image?: ImagePayload;
  question?: LessonQuestionPayload;
};
export type LessonPayload = { lessonId: string; steps: LessonStepPayload[] };

export interface ComponentPayloads {
  hero: HeroPayload;
  accordion: AccordionPayload;
  lesson: LessonPayload;
}

/** The catalogue: every site's descriptor declares these (content-components.md §8.1). */
export type ComponentName = keyof ComponentPayloads;

/**
 * Fence form of the `question` component (content-components.md §4.6). Option
 * IDs are the stable answer identities; `correct` lists option IDs, so
 * correctness does not depend on option order or text.
 */
export type QuestionOptionPayload = { id: string; text: string };
export type QuestionFencePayload = {
  id: string;
  version: '1';
  select: 'single' | 'multiple';
  prompt: string;
  options: QuestionOptionPayload[];
  correct: string[];
  explanation: string;
};

/**
 * Fence components outside the catalogue: only sites that use them declare
 * them ("used ⇒ declared", like the `:::question` block they share the name
 * and HTML family with).
 */
export interface OptionalComponentPayloads {
  question: QuestionFencePayload;
}

export type OptionalComponentName = keyof OptionalComponentPayloads;

/** Every name a ```component fence can use. */
export type FenceComponentName = ComponentName | OptionalComponentName;

type FencePayloads = ComponentPayloads & OptionalComponentPayloads;

/** A component name with its validated payload. */
export type ComponentPayload = { [N in FenceComponentName]: { name: N; value: FencePayloads[N] } }[FenceComponentName];

/**
 * What the validator returns for a mapping: only the values that passed their
 * checks (a field that failed is absent; a list item that failed is undefined).
 * Without diagnostics it is the component's full payload.
 */
export type ValidatedValue = { [field: string]: ValidatedField };
export type ValidatedField = string | string[] | ValidatedValue | Array<ValidatedValue | undefined>;
