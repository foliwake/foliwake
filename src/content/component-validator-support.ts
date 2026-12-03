// What the component validator reports and the helpers its walker shares: the result types,
// ValidatorContext and the message helpers (typeMismatch, missingFix). schemas.ts re-exports the
// result types.

import type { Scalar } from 'yaml';
import { describeNode, isScalar, nodeOffset } from '@foliwake/release-formats/yaml';
import type { FieldOwner, FieldSpec } from './component-schemas.js';
import type { FenceComponentName, ValidatedValue } from './component-payloads.js';

// ---- validator results ---------------------------------------------------

/** A component diagnostic before positions: `offset` is in the fence's YAML text. */
export interface ComponentIssue {
  code: string;
  offset: number;
  field: string | null;
  message: string;
  fix: string;
}

/** A string field of type `image`, collected for the image checks. */
export interface ComponentImageReference {
  field: string;
  value: string;
  node: Scalar<string>;
}

/** A string field of type `markdown` (lesson `body`), collected for the Markdown checks. */
export interface ComponentMarkdownField {
  field: string;
  value: string;
  node: Scalar<string>;
  keyNode: unknown;
}

/** `name` and `value` are both null unless the fence names a known component. */
export type ComponentValidation = {
  images: ComponentImageReference[];
  markdown: ComponentMarkdownField[];
  /** field path → its YAML value node (or key node when the value is absent). */
  nodes: Map<string, unknown>;
  diagnostics: ComponentIssue[];
} & ({ name: null; value: null } | { name: FenceComponentName; value: ValidatedValue });

export interface ValidatorContext {
  sourceOf: (node: unknown) => string;
  images: ComponentImageReference[];
  markdown: ComponentMarkdownField[];
  nodes: Map<string, unknown>;
  rootOwner: FieldOwner | null;
  report(
    code: string,
    offset: number,
    field: string | null,
    message: string,
    fix: string,
    owner?: FieldOwner | null,
  ): void;
}

export function isStringScalar(node: unknown): node is Scalar<string> {
  return isScalar(node) && typeof node.value === 'string';
}

export function isNullScalar(node: unknown): boolean {
  return node === null || node === undefined || (isScalar(node) && node.value === null);
}

export function lastSegment(field: string): string {
  const match = /([^.\]]+)$/.exec(field);
  return match ? match[1] : field;
}

export function firstFieldName(owner: FieldOwner): string {
  return Object.keys(owner.fields)[0];
}

// "a and b", "a, b and c".
export function listText(items: readonly string[]): string {
  return items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Validator context: `report(code, offset, field, message, fix)`,
 * `sourceOf(node)`, and `images` (collected image references).
 */
export function typeMismatch(
  ctx: ValidatorContext,
  spec: FieldSpec,
  node: unknown,
  field: string,
  owner: FieldOwner,
): void {
  const key = lastSegment(field);
  const found = describeNode(node);
  let message: string;
  let fix: string;
  switch (spec.type) {
    case 'list': {
      const first = firstFieldName(spec.item);
      message = `Expected a list of items, found ${found}.`;
      fix = `Start each item with \`- ${first}:\` on its own line.`;
      break;
    }
    case 'mapping': {
      const names = Object.keys(spec.fields).filter((n) => spec.fields[n].required);
      message = `Expected a mapping with ${listText(names)}, found ${found}.`;
      fix = `Write ${listText(names.map((n) => `\`${n}:\``))} on indented lines below \`${key}:\`.`;
      break;
    }
    case 'idMap': {
      message = `Expected a mapping of ${spec.noun} IDs to text, found ${found}.`;
      fix = `Write one \`<id>: <${spec.placeholder}>\` line per ${spec.noun} on indented lines below \`${key}:\`, for example \`a1: …\`.`;
      break;
    }
    default: {
      message = `Expected a string, found ${found}.`;
      if (isScalar(node) && node.value !== null) {
        fix = `Quote it: \`${key}: "${ctx.sourceOf(node)}"\`.`;
      } else if (isNullScalar(node)) {
        fix = `Write the text after \`${key}:\`.`;
      } else {
        fix = `Write \`${key}\` as a single line of text.`;
      }
    }
  }
  ctx.report('COMPONENT_FIELD_TYPE', nodeOffset(node), field, message, fix, owner);
}

export function missingFix(name: string, spec: FieldSpec): string {
  if (spec.type === 'list') return `Add \`${name}:\` with at least one \`- ${firstFieldName(spec.item)}:\` entry.`;
  if (spec.type === 'idMap')
    return `Add \`${name}:\` with at least ${spec.minItems} \`<id>: <${spec.placeholder}>\` lines below it.`;
  if (spec.type === 'mapping') {
    const names = Object.keys(spec.fields).filter((n) => spec.fields[n].required);
    return `Add \`${name}:\` with ${listText(names.map((n) => `\`${n}:\``))} below it.`;
  }
  return `Add \`${name}: <${spec.placeholder}>\`.`;
}
