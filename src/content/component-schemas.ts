// Component schema shapes and the declarative tables (§4.2–4.3): the catalogue
// COMPONENT_SCHEMAS, the optional fence components and their names. The validator
// in component-validator.ts walks these objects; schemas.ts re-exports them.

import type { ComponentName, FenceComponentName, OptionalComponentName } from './component-payloads.js';

// ---- schema shapes ------------------------------------------------------

/** A string-valued field: plain text, an image path, Markdown or a source ID. */
export interface ScalarFieldSpec {
  type: 'string' | 'image' | 'markdown' | 'id';
  required: boolean;
  placeholder: string;
  allowEmpty?: boolean;
  element?: string;
  heading?: number;
}

/** Fields of a mapping, a list item or a component, with the names used in messages. */
export interface FieldOwner {
  label: string;
  noun: string;
  allowedLabel: string;
  fields: Readonly<Record<string, FieldSpec>>;
}

export interface MappingFieldSpec extends FieldOwner {
  type: 'mapping';
  required: boolean;
  element: string;
  placeholder?: null;
}

export interface ListItemSpec extends FieldOwner {
  element: string;
}

export interface ListFieldSpec {
  type: 'list';
  required: boolean;
  minItems: number;
  element: string;
  item: ListItemSpec;
}

/**
 * A string that must be one of `values` (the fence `question`: `select`,
 * `version`). Not coerced: `version: 1` is a number (COMPONENT_FIELD_TYPE).
 * Another string reports `code`.
 */
export interface EnumFieldSpec {
  type: 'enum';
  required: boolean;
  placeholder: string;
  values: readonly string[];
  code: string;
}

/**
 * An ordered mapping of source IDs to non-empty text (the fence `question`
 * `options`): keys are the stable identities, the mapping order is the
 * display order. At least `minItems` entries.
 */
export interface IdMapFieldSpec {
  type: 'idMap';
  required: boolean;
  placeholder: string;
  minItems: number;
  noun: string;
}

/**
 * Source IDs separated by commas and/or spaces in one string (the fence
 * `question` `correct`). Each must match SOURCE_ID_PATTERN, none twice; which
 * IDs are valid references is a cross-check of the component.
 */
export interface IdListFieldSpec {
  type: 'idList';
  required: boolean;
  placeholder: string;
}

export type FieldSpec =
  ScalarFieldSpec | EnumFieldSpec | IdMapFieldSpec | IdListFieldSpec | MappingFieldSpec | ListFieldSpec;

export interface ComponentSchema extends FieldOwner {
  name: FenceComponentName;
}

// Source identifiers kept as they are (lesson, step, question and option IDs,
// letters, digits, `-` and `_`, starting with a letter or digit.
export const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    const children: unknown[] = Object.values(value); // the same own enumerable keys, in order, as Object.keys
    for (const child of children) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const COMPONENT_SCHEMAS: Readonly<Record<ComponentName, ComponentSchema>> = deepFreeze({
  hero: {
    name: 'hero',
    label: 'Hero',
    noun: 'hero',
    allowedLabel: 'fields',
    fields: {
      title: { type: 'string', required: true, placeholder: 'heading text', element: 'h2', heading: 2 },
      description: { type: 'string', required: false, placeholder: 'short text', element: 'p' },
      image: {
        type: 'mapping',
        required: false,
        element: 'img',
        label: 'Hero image',
        noun: 'hero image',
        allowedLabel: 'image fields',
        placeholder: null,
        fields: {
          src: { type: 'image', required: true, placeholder: './images/example.jpg' },
          alt: { type: 'string', required: true, allowEmpty: true, placeholder: 'image description' },
        },
      },
    },
  },
  accordion: {
    name: 'accordion',
    label: 'Accordion',
    noun: 'accordion',
    allowedLabel: 'fields',
    fields: {
      title: { type: 'string', required: false, placeholder: 'heading text', element: 'h2', heading: 2 },
      items: {
        type: 'list',
        required: true,
        minItems: 1,
        element: 'div',
        item: {
          element: 'details',
          label: 'Accordion item',
          noun: 'accordion item',
          allowedLabel: 'item fields',
          fields: {
            title: { type: 'string', required: true, placeholder: 'question text', element: 'summary' },
            answer: { type: 'string', required: true, placeholder: 'answer text', element: 'p' },
          },
        },
      },
    },
  },
  lesson: {
    name: 'lesson',
    label: 'Lesson',
    noun: 'lesson',
    allowedLabel: 'fields',
    fields: {
      lessonId: { type: 'id', required: true, placeholder: 'source-lesson-id' },
      steps: {
        type: 'list',
        required: true,
        minItems: 1,
        element: 'ol',
        item: {
          element: 'li',
          label: 'Lesson step',
          noun: 'lesson step',
          allowedLabel: 'step fields',
          fields: {
            id: { type: 'id', required: true, placeholder: 'source-step-id' },
            title: { type: 'string', required: true, placeholder: 'step heading', element: 'h2', heading: 2 },
            body: { type: 'markdown', required: true, placeholder: 'explanation text' },
            image: {
              type: 'mapping',
              required: false,
              element: 'img',
              label: 'Step image',
              noun: 'step image',
              allowedLabel: 'image fields',
              fields: {
                src: { type: 'image', required: true, placeholder: './images/example.png' },
                alt: { type: 'string', required: true, allowEmpty: true, placeholder: 'image description' },
              },
            },
            question: {
              type: 'mapping',
              required: false,
              element: 'form',
              label: 'Question',
              noun: 'question',
              allowedLabel: 'question fields',
              fields: {
                id: { type: 'id', required: true, placeholder: 'source-question-id' },
                prompt: { type: 'string', required: true, placeholder: 'question text', element: 'legend' },
                setup: { type: 'string', required: false, placeholder: 'situation text', element: 'p' },
                options: {
                  type: 'list',
                  required: true,
                  minItems: 2,
                  element: 'div',
                  item: {
                    element: 'label',
                    label: 'Answer option',
                    noun: 'answer option',
                    allowedLabel: 'option fields',
                    fields: {
                      id: { type: 'id', required: true, placeholder: 'option-id' },
                      text: { type: 'string', required: true, placeholder: 'answer text', element: 'span' },
                      feedback: { type: 'string', required: false, placeholder: 'why this answer is right or wrong' },
                    },
                  },
                },
                correct: { type: 'id', required: true, placeholder: 'id of the correct option' },
                feedback: { type: 'string', required: true, placeholder: 'explanation shown after every answer' },
              },
            },
          },
        },
      },
    },
  },
});

export const COMPONENT_NAMES: readonly string[] = Object.freeze(Object.keys(COMPONENT_SCHEMAS).sort());

/** Whether `name` is a catalogue component (an own key of COMPONENT_SCHEMAS). */
export function isComponentName(name: string): name is ComponentName {
  return Object.hasOwn(COMPONENT_SCHEMAS, name);
}

/**
 * Stable option IDs (content-components.md §4.6): a source ID that starts
 * with a letter. The Google Docs connector reads a field-path segment that
 * starts with a digit as a list position (`options.1`), so a letter first
 * keeps every option ID writable as an `options.<id>` table row. The sidebar
 * issues `a1`, `a2`, … and never reuses an ID within an edit.
 */
export const OPTION_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Supported `version` values of the fence `question`. */
export const QUESTION_VERSIONS: readonly string[] = Object.freeze(['1']);

/** The `ratio` values of an `embed` (EmbedRatio); absent: `16/9`. */
export const EMBED_RATIOS: readonly string[] = Object.freeze(['16/9', '4/3', '1/1', '9/16']);

/**
 * Fence components outside the catalogue (OptionalComponentPayloads). Not
 * part of COMPONENT_SCHEMAS, so the descriptor rule "every catalogue name is
 * declared" is unchanged; a page that uses one lists it in `components`, so
 * "used ⇒ declared" applies at check, preview and publish.
 */
export const OPTIONAL_COMPONENT_SCHEMAS: Readonly<Record<OptionalComponentName, ComponentSchema>> = deepFreeze({
  question: {
    name: 'question',
    label: 'Question',
    noun: 'question',
    allowedLabel: 'fields',
    fields: {
      id: { type: 'id', required: true, placeholder: 'question-id' },
      version: {
        type: 'enum',
        required: true,
        placeholder: '"1"',
        values: QUESTION_VERSIONS,
        code: 'COMPONENT_VERSION_UNSUPPORTED',
      },
      select: {
        type: 'enum',
        required: true,
        placeholder: 'single',
        values: ['single', 'multiple'],
        code: 'COMPONENT_FIELD_VALUE',
      },
      prompt: { type: 'string', required: true, placeholder: 'question text', element: 'legend' },
      options: { type: 'idMap', required: true, minItems: 2, placeholder: 'answer text', noun: 'answer option' },
      correct: { type: 'idList', required: true, placeholder: 'IDs of the correct options, e.g. a2' },
      explanation: {
        type: 'string',
        required: true,
        placeholder: 'explanation shown after every answer',
        element: 'p',
      },
    },
  },
  embed: {
    name: 'embed',
    label: 'Embed',
    noun: 'embed',
    allowedLabel: 'fields',
    fields: {
      url: { type: 'string', required: true, placeholder: 'https://www.youtube.com/watch?v=…', element: 'a' },
      title: { type: 'string', required: true, placeholder: 'what the video shows', element: 'span' },
      poster: { type: 'image', required: false, placeholder: './images/poster.jpg' },
      ratio: {
        type: 'enum',
        required: false,
        placeholder: '16/9',
        values: EMBED_RATIOS,
        code: 'COMPONENT_FIELD_VALUE',
      },
    },
  },
});

/** Every name a fence can use, sorted (messages and suggestions). */
export const FENCE_COMPONENT_NAMES: readonly string[] = Object.freeze(
  [...COMPONENT_NAMES, ...Object.keys(OPTIONAL_COMPONENT_SCHEMAS)].sort(),
);

function isOptionalComponentName(name: string): name is OptionalComponentName {
  return Object.hasOwn(OPTIONAL_COMPONENT_SCHEMAS, name);
}

/** Whether `name` is a known fence component (catalogue or optional). */
export function isFenceComponentName(name: string): name is FenceComponentName {
  return isComponentName(name) || isOptionalComponentName(name);
}

export function schemaFor(name: FenceComponentName): ComponentSchema {
  return isComponentName(name) ? COMPONENT_SCHEMAS[name] : OPTIONAL_COMPONENT_SCHEMAS[name];
}
