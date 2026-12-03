// The string-valued fields of a component: plain text, image paths, Markdown and IDs
// (validateScalar), `enum` and `idList` (textNode, then validateEnum or validateIdList).

import type { Scalar } from 'yaml';
import { nodeOffset } from '@foliwake/release-formats/yaml';
import type { EnumFieldSpec, FieldOwner, IdListFieldSpec, ScalarFieldSpec } from './component-schemas.js';
import { SOURCE_ID_PATTERN } from './component-schemas.js';
import {
  type ValidatorContext,
  isNullScalar,
  isStringScalar,
  lastSegment,
  missingFix,
  typeMismatch,
} from './component-validator-support.js';

export function validateScalar(
  ctx: ValidatorContext,
  spec: ScalarFieldSpec,
  node: unknown,
  field: string,
  owner: FieldOwner,
  keyNode: unknown,
): string | undefined {
  if (!isStringScalar(node)) {
    if (spec.required && isNullScalar(node)) {
      ctx.report(
        'COMPONENT_FIELD_MISSING',
        nodeOffset(keyNode),
        field,
        `${owner.label} is missing a value for required field "${lastSegment(field)}".`,
        missingFix(lastSegment(field), spec),
        owner,
      );
    } else {
      typeMismatch(ctx, spec, node, field, owner);
    }
    return undefined;
  }
  if (!spec.allowEmpty && node.value.trim() === '') {
    ctx.report(
      'COMPONENT_FIELD_EMPTY',
      nodeOffset(node),
      field,
      `Field "${lastSegment(field)}" must not be empty.`,
      missingFix(lastSegment(field), spec),
      owner,
    );
    return undefined;
  }
  if (spec.type === 'id' && !SOURCE_ID_PATTERN.test(node.value)) {
    ctx.report(
      'COMPONENT_ID_INVALID',
      nodeOffset(node),
      field,
      `Identifier ${JSON.stringify(node.value)} is not valid.`,
      'Use at most 64 letters, digits, `-` or `_`, starting with a letter or digit. Copy source IDs exactly; do not invent new ones.',
      owner,
    );
    return undefined;
  }
  if (spec.type === 'image') ctx.images.push({ field, value: node.value, node });
  if (spec.type === 'markdown') ctx.markdown.push({ field, value: node.value, node, keyNode });
  return node.value;
}

// The string value of an `enum` or `idList` field, or undefined after reporting why there is none.
export function textNode(
  ctx: ValidatorContext,
  spec: EnumFieldSpec | IdListFieldSpec,
  node: unknown,
  field: string,
  owner: FieldOwner,
  keyNode: unknown,
): Scalar<string> | undefined {
  if (!isStringScalar(node)) {
    if (spec.required && isNullScalar(node)) {
      ctx.report(
        'COMPONENT_FIELD_MISSING',
        nodeOffset(keyNode),
        field,
        `${owner.label} is missing a value for required field "${lastSegment(field)}".`,
        missingFix(lastSegment(field), spec),
        owner,
      );
    } else {
      typeMismatch(ctx, spec, node, field, owner);
    }
    return undefined;
  }
  if (node.value.trim() === '') {
    ctx.report(
      'COMPONENT_FIELD_EMPTY',
      nodeOffset(node),
      field,
      `Field "${lastSegment(field)}" must not be empty.`,
      missingFix(lastSegment(field), spec),
      owner,
    );
    return undefined;
  }
  return node;
}

export function validateEnum(
  ctx: ValidatorContext,
  spec: EnumFieldSpec,
  node: Scalar<string>,
  field: string,
  owner: FieldOwner,
): string | undefined {
  if (!spec.values.includes(node.value)) {
    const allowed = spec.values.map((v) => JSON.stringify(v)).join(', ');
    ctx.report(
      spec.code,
      nodeOffset(node),
      field,
      spec.code === 'COMPONENT_VERSION_UNSUPPORTED'
        ? `${owner.label} version ${JSON.stringify(node.value)} is not supported.`
        : `Field "${lastSegment(field)}" must be one of ${allowed}, found ${JSON.stringify(node.value)}.`,
      spec.code === 'COMPONENT_VERSION_UNSUPPORTED'
        ? `Supported versions: ${allowed}. Content written for a newer version needs an engine that supports it; do not change the number by hand.`
        : `Write \`${lastSegment(field)}: ${spec.values[0]}\`${spec.values.length > 1 ? ` (or ${spec.values.slice(1).join(', ')})` : ''}.`,
      owner,
    );
    return undefined;
  }
  return node.value;
}

export function validateIdList(
  ctx: ValidatorContext,
  spec: IdListFieldSpec,
  node: Scalar<string>,
  field: string,
  owner: FieldOwner,
): string[] | undefined {
  const ids = node.value
    .trim()
    .split(/[\s,]+/)
    .filter((id) => id !== '');
  // Only separators (e.g. ", ,"): not empty as a string, but it names no ID. A content error at the
  // value, never an empty list that reaches the renderer.
  if (ids.length === 0) {
    ctx.report(
      'COMPONENT_FIELD_EMPTY',
      nodeOffset(node),
      field,
      `Field "${lastSegment(field)}" lists no identifier (only separators).`,
      missingFix(lastSegment(field), spec),
      owner,
    );
    return undefined;
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (!SOURCE_ID_PATTERN.test(id)) {
      ctx.report(
        'COMPONENT_ID_INVALID',
        nodeOffset(node),
        field,
        `Identifier ${JSON.stringify(id)} in "${lastSegment(field)}" is not valid.`,
        'List option IDs separated by commas, for example `a1, a3`. Use the IDs exactly as written in `options`.',
        owner,
      );
      return undefined;
    }
    if (seen.has(id)) {
      ctx.report(
        'COMPONENT_ID_DUPLICATE',
        nodeOffset(node),
        field,
        `Identifier ${JSON.stringify(id)} is listed twice in "${lastSegment(field)}".`,
        `List each ID once in \`${lastSegment(field)}\`.`,
        owner,
      );
      return undefined;
    }
    seen.add(id);
  }
  return ids;
}
