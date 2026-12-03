// The hand-written validator over the YAML Document AST (§1, §3.4): one generic walker
// driven by the declarative schemas of component-schemas.ts.

import type { Pair, YAMLMap } from 'yaml';
import {
  describeNode,
  indexField,
  isMap,
  isScalar,
  isSeq,
  joinField,
  nodeOffset,
} from '@foliwake/release-formats/yaml';
import { suggestName } from './diagnostics.js';
import type { FieldOwner, FieldSpec, IdMapFieldSpec, ListFieldSpec, ScalarFieldSpec } from './component-schemas.js';
import { OPTION_ID_PATTERN } from './component-schemas.js';
import type { ValidatedField, ValidatedValue } from './component-payloads.js';
import {
  type ValidatorContext,
  firstFieldName,
  isNullScalar,
  isStringScalar,
  lastSegment,
  listText,
  missingFix,
  typeMismatch,
} from './component-validator-support.js';
import { textNode, validateEnum, validateIdList, validateScalar } from './component-text-fields.js';

function validateValue(
  ctx: ValidatorContext,
  spec: FieldSpec,
  node: unknown,
  field: string,
  owner: FieldOwner,
  keyNode: unknown,
): ValidatedField | undefined {
  switch (spec.type) {
    case 'string':
    case 'image':
    case 'markdown':
    case 'id':
      return validateScalar(ctx, spec, node, field, owner, keyNode);
    case 'enum':
    case 'idList': {
      const text = textNode(ctx, spec, node, field, owner, keyNode);
      if (text === undefined) return undefined;
      return spec.type === 'enum'
        ? validateEnum(ctx, spec, text, field, owner)
        : validateIdList(ctx, spec, text, field, owner);
    }
    case 'idMap':
      return validateIdMap(ctx, spec, node, field, owner, keyNode);
    case 'mapping': {
      if (!isMap(node)) {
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
      return validateMapping(ctx, spec, node, field, false);
    }
    case 'list':
      return validateList(ctx, spec, node, field, owner, keyNode);
    default: {
      const unknownSpec: { type: string } = spec; // never for a well-formed schema
      throw new Error(`Unknown schema type ${unknownSpec.type}`);
    }
  }
}

function validateIdMap(
  ctx: ValidatorContext,
  spec: IdMapFieldSpec,
  node: unknown,
  field: string,
  owner: FieldOwner,
  keyNode: unknown,
): ValidatedValue[] | undefined {
  if (!isMap(node)) {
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
  if (node.items.length < spec.minItems) {
    ctx.report(
      node.items.length > 0 ? 'COMPONENT_LIST_TOO_SHORT' : 'COMPONENT_LIST_EMPTY',
      nodeOffset(node.items.length > 0 ? node : keyNode),
      field,
      `${owner.label} needs at least ${spec.minItems} entries in "${lastSegment(field)}".`,
      `Add another \`<id>: <${spec.placeholder}>\` line below \`${lastSegment(field)}:\`.`,
      owner,
    );
    return undefined;
  }
  const entries: ValidatedValue[] = [];
  let ok = true;
  const text: ScalarFieldSpec = { type: 'string', required: true, placeholder: spec.placeholder };
  for (const pair of node.items) {
    const keyText = isScalar(pair.key) && pair.key.value !== null ? String(pair.key.value) : ctx.sourceOf(pair.key);
    if (!isStringScalar(pair.key) || !OPTION_ID_PATTERN.test(pair.key.value)) {
      ok = false;
      ctx.report(
        'COMPONENT_ID_INVALID',
        nodeOffset(pair.key),
        joinField(field, keyText),
        `${spec.noun[0].toUpperCase()}${spec.noun.slice(1)} ID ${JSON.stringify(keyText)} is not valid.`,
        'Use at most 64 letters, digits, `-` or `_`, starting with a letter (for example `a1`). Keep IDs as they are when you edit or translate the text.',
        owner,
      );
      continue;
    }
    const entryField = joinField(field, pair.key.value);
    ctx.nodes.set(entryField, pair.value ?? pair.key);
    const value = validateValue(ctx, text, pair.value, entryField, owner, pair.key);
    if (typeof value !== 'string') {
      ok = false;
      continue;
    }
    entries.push({ id: pair.key.value, text: value });
  }
  return ok ? entries : undefined;
}

function validateList(
  ctx: ValidatorContext,
  spec: ListFieldSpec,
  node: unknown,
  field: string,
  owner: FieldOwner,
  keyNode: unknown,
): Array<ValidatedValue | undefined> | undefined {
  if (!isSeq(node)) {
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
  if (node.items.length < (spec.minItems ?? 0)) {
    ctx.report(
      spec.minItems > 1 && node.items.length > 0 ? 'COMPONENT_LIST_TOO_SHORT' : 'COMPONENT_LIST_EMPTY',
      nodeOffset(node),
      field,
      `${owner.label} needs at least ${spec.minItems} entr${spec.minItems === 1 ? 'y' : 'ies'} in "${lastSegment(field)}".`,
      `Add an entry starting with \`- ${firstFieldName(spec.item)}:\`.`,
      owner,
    );
    return undefined;
  }
  const items: Array<ValidatedValue | undefined> = [];
  node.items.forEach((itemNode, index) => {
    const itemField = indexField(field, index);
    if (!isMap(itemNode)) {
      const names = Object.keys(spec.item.fields).filter((n) => spec.item.fields[n].required);
      ctx.report(
        'COMPONENT_FIELD_TYPE',
        nodeOffset(itemNode),
        itemField,
        `Expected ${/^[aeiou]/.test(spec.item.noun) ? 'an' : 'a'} ${spec.item.noun} with ${listText(names)}, found ${describeNode(itemNode)}.`,
        `Write each entry as \`- ${names[0]}: …\` with the other fields indented below it.`,
        owner,
      );
      items.push(undefined);
      return;
    }
    items.push(validateMapping(ctx, spec.item, itemNode, itemField, false));
  });
  return items;
}

/**
 * Validates a mapping node against `owner.fields`. `isRoot` allows `name`.
 * Returns a plain object holding only validated values.
 */
export function validateMapping(
  ctx: ValidatorContext,
  owner: FieldOwner,
  mapNode: YAMLMap<unknown, unknown>,
  fieldPrefix: string,
  isRoot: boolean,
): ValidatedValue {
  const allowed = Object.keys(owner.fields);
  const present = new Map<string, Pair<unknown, unknown>>();
  for (const pair of mapNode.items) {
    const keyNode = pair.key;
    const keyName = isScalar(keyNode) && keyNode.value !== null ? String(keyNode.value) : ctx.sourceOf(keyNode);
    if (isRoot && keyName === 'name' && isStringScalar(keyNode)) continue;
    if (isStringScalar(keyNode) && Object.hasOwn(owner.fields, keyName)) {
      if (!present.has(keyName)) present.set(keyName, pair);
      continue;
    }
    const suggestion = suggestName(keyName, allowed);
    const allowedList = (isRoot ? ['name', ...allowed] : allowed).join(', ');
    const allowedText = `Allowed ${owner.allowedLabel}: ${allowedList}.`;
    ctx.report(
      'COMPONENT_FIELD_UNKNOWN',
      nodeOffset(keyNode),
      joinField(fieldPrefix, keyName),
      `Unknown field "${keyName}" in ${owner.noun}.`,
      suggestion ? `Did you mean "${suggestion}"? ${allowedText}` : allowedText,
      ctx.rootOwner,
    );
  }

  const result: ValidatedValue = {};
  for (const name of allowed) {
    const spec = owner.fields[name];
    const field = joinField(fieldPrefix, name);
    const pair = present.get(name);
    if (!pair) {
      if (spec.required) {
        ctx.report(
          'COMPONENT_FIELD_MISSING',
          nodeOffset(mapNode),
          field,
          `${owner.label} is missing required field "${name}".`,
          missingFix(name, spec),
          ctx.rootOwner,
        );
      }
      continue;
    }
    ctx.nodes.set(field, pair.value ?? pair.key);
    const value = validateValue(ctx, spec, pair.value, field, owner, pair.key);
    if (value !== undefined) result[name] = value;
  }
  return result;
}
