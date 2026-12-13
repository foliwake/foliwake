// Component schemas (§4.2–4.3) and the small hand-written validator over the
// YAML Document AST (§1, §3.4): the entry point. The schemas live in component-schemas.ts,
// the payload types in component-payloads.ts, the walker in component-validator.ts and the
// checks across fields in component-cross-checks.ts; this file re-exports them.

import { describeNode, isMap, nodeOffset } from '@foliwake/release-formats/yaml';
import { suggestName } from './diagnostics.js';
import { FENCE_COMPONENT_NAMES, isFenceComponentName, schemaFor } from './component-schemas.js';
import type { FenceComponentName } from './component-payloads.js';
import { validateMapping } from './component-validator.js';
import { type ComponentIssue, type ComponentValidation, type ValidatorContext, isStringScalar } from './component-validator-support.js';
import { CROSS_CHECKS } from './component-cross-checks.js';

export type {
  ComponentSchema,
  EnumFieldSpec,
  FieldOwner,
  FieldSpec,
  IdListFieldSpec,
  IdMapFieldSpec,
  ListFieldSpec,
  ListItemSpec,
  MappingFieldSpec,
  ScalarFieldSpec,
} from './component-schemas.js';
export {
  COMPONENT_NAMES,
  COMPONENT_SCHEMAS,
  EMBED_RATIOS,
  FENCE_COMPONENT_NAMES,
  OPTION_ID_PATTERN,
  OPTIONAL_COMPONENT_SCHEMAS,
  QUESTION_VERSIONS,
  SOURCE_ID_PATTERN,
  isComponentName,
  isFenceComponentName,
} from './component-schemas.js';
export type * from './component-payloads.js';
export type {
  ComponentImageReference,
  ComponentIssue,
  ComponentMarkdownField,
  ComponentValidation,
} from './component-validator-support.js';

/**
 * Validates a component fence's YAML contents (already free of YAML issues).
 *
 * Diagnostics are `{code, offset, field, message, fix}` with offsets in the
 * YAML text; `name` is set only for a known schema name.
 */
export function validateComponent(contents: unknown, sourceOf: (node: unknown) => string): ComponentValidation {
  const diagnostics: ComponentIssue[] = [];
  const ctx: ValidatorContext = {
    sourceOf,
    images: [],
    markdown: [],
    nodes: new Map(),
    rootOwner: null,
    report(code, offset, field, message, fix) {
      diagnostics.push({ code, offset, field: field || null, message, fix });
    },
  };

  if (!isMap(contents)) {
    ctx.report(
      'COMPONENT_NOT_MAPPING',
      contents ? nodeOffset(contents) : 0,
      null,
      `A component fence must contain a YAML mapping, found ${describeNode(contents)}.`,
      'Start the fence with `name: <component>` followed by its fields.',
    );
    return { name: null, value: null, images: [], markdown: [], nodes: ctx.nodes, diagnostics };
  }

  const namePair = contents.items.find((pair) => isStringScalar(pair.key) && pair.key.value === 'name');
  if (!namePair || !isStringScalar(namePair.value) || namePair.value.value.trim() === '') {
    ctx.report(
      'COMPONENT_NAME_MISSING',
      namePair && namePair.value ? nodeOffset(namePair.value) : nodeOffset(contents),
      'name',
      namePair ? 'The component `name` must be a string.' : 'The component has no `name`.',
      `Add \`name: <component>\`. Known components: ${FENCE_COMPONENT_NAMES.join(', ')}.`,
    );
    return { name: null, value: null, images: [], markdown: [], nodes: ctx.nodes, diagnostics };
  }

  const name = namePair.value.value;
  // Checked against the schema list before it is used anywhere else.
  if (!isFenceComponentName(name)) {
    const suggestion = suggestName(name, FENCE_COMPONENT_NAMES);
    ctx.report(
      'COMPONENT_NAME_UNKNOWN',
      nodeOffset(namePair.value),
      'name',
      `Unknown component ${JSON.stringify(name)}.`,
      `${suggestion ? `Did you mean "${suggestion}"? ` : ''}Known components: ${FENCE_COMPONENT_NAMES.join(', ')}.`,
    );
    return { name: null, value: null, images: [], markdown: [], nodes: ctx.nodes, diagnostics };
  }

  const schema = schemaFor(name);
  ctx.rootOwner = schema;
  const value = validateMapping(ctx, schema, contents, '', true);
  if (Object.hasOwn(CROSS_CHECKS, name)) CROSS_CHECKS[name]?.(value, ctx, schema);
  return { name, value, images: ctx.images, markdown: ctx.markdown, nodes: ctx.nodes, diagnostics };
}

/** Known component name of a YAML mapping, without validating anything else. */
export function knownComponentName(contents: unknown): FenceComponentName | null {
  if (!isMap(contents)) return null;
  const pair = contents.items.find((p) => isStringScalar(p.key) && p.key.value === 'name');
  if (!pair || !isStringScalar(pair.value)) return null;
  return isFenceComponentName(pair.value.value) ? pair.value.value : null;
}
