// TypeScript declarations from the JSON Schemas of core's procedures (tools/core-contract.mjs).
// Covers what zod's toJSONSchema writes for core: objects, arrays, tuples, enums, constants, unions,
// intersections, records and nullable types. Lines stay within 120 columns.

const WIDTH = 120;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const keyOf = (name) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));
const literal = (value) => JSON.stringify(value);
const pad = (depth) => '  '.repeat(depth);

/** A union or intersection: on one line when it fits, else one member per line. */
function joined(parts, separator, depth) {
  const unique = [...new Set(parts)];
  if (unique.length === 1) return unique[0];
  const line = unique.join(` ${separator} `);
  if (!line.includes('\n') && pad(depth).length + line.length <= WIDTH - 10) return line;
  return unique.map((part) => `\n${pad(depth + 1)}${separator} ${part}`).join('');
}

function comment(schema, depth) {
  if (typeof schema.description !== 'string') return '';
  const text = schema.description.replaceAll('*/', '* /');
  return `${pad(depth)}/** ${text} */\n`;
}

function objectType(schema, depth) {
  const required = new Set(schema.required ?? []);
  const lines = Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const optional = required.has(name) ? '' : '?';
    const type = typeOf(property, depth + 1);
    return `${comment(property, depth + 1)}${pad(depth + 1)}${keyOf(name)}${optional}: ${type};`;
  });
  const extra = schema.additionalProperties;
  if (extra && typeof extra === 'object') lines.push(`${pad(depth + 1)}[key: string]: ${typeOf(extra, depth + 1)};`);
  if (extra === true) lines.push(`${pad(depth + 1)}[key: string]: unknown;`);
  if (lines.length === 0) return extra === false ? 'Record<string, never>' : 'Record<string, unknown>';
  return `{\n${lines.join('\n')}\n${pad(depth)}}`;
}

function arrayType(schema, depth) {
  if (Array.isArray(schema.prefixItems)) {
    const items = schema.prefixItems.map((item) => typeOf(item, depth));
    return `[${items.join(', ')}]`;
  }
  const item = schema.items ? typeOf(schema.items, depth) : 'unknown';
  return /^[\w.$]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
}

const SIMPLE = { string: 'string', number: 'number', integer: 'number', boolean: 'boolean', null: 'null' };

function singleType(schema, type, depth) {
  if (type === 'object') return objectType(schema, depth);
  if (type === 'array') return arrayType(schema, depth);
  if (SIMPLE[type]) return SIMPLE[type];
  throw new TypeError(`core-contract: no TypeScript for JSON Schema type ${type}`);
}

const alternatives = (schema) => (schema && typeof schema === 'object' ? (schema.anyOf ?? schema.oneOf) : undefined);

/** The members of a union, nested unions and enums flattened: `A | (B | C)` is `A | B | C`. */
function members(schema) {
  return alternatives(schema).flatMap((member) => {
    if (Array.isArray(member?.enum)) return member.enum.map((value) => ({ const: value }));
    return alternatives(member) ? members(member) : [member];
  });
}

/** The TypeScript type of one JSON Schema, indented for `depth`. */
export function typeOf(schema, depth = 0) {
  if (schema === true || schema === undefined || schema === null) return 'unknown';
  if (schema === false) return 'never';
  if (schema.$ref !== undefined) throw new TypeError(`core-contract: references are not supported (${schema.$ref})`);
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum)) return joined(schema.enum.map(literal), '|', depth);
  if (alternatives(schema)) return joined(members(schema).map((s) => typeOf(s, depth + 1)), '|', depth);
  if (Array.isArray(schema.allOf)) return joined(schema.allOf.map((s) => typeOf(s, depth + 1)), '&', depth);
  if (Array.isArray(schema.type)) return joined(schema.type.map((t) => singleType(schema, t, depth)), '|', depth);
  if (typeof schema.type === 'string') return singleType(schema, schema.type, depth);
  return 'unknown';
}

function procedureEntry(name, { type, input, output }) {
  const inputType = input === null ? 'void' : typeOf(input, 1);
  const outputType = output === null ? 'unknown' : typeOf(output, 1);
  return [
    `  ${literal(name)}: {`,
    `    type: ${literal(type)};`,
    `    input: ${inputType.replaceAll('\n', '\n  ')};`,
    `    output: ${outputType.replaceAll('\n', '\n  ')};`,
    '  };',
  ].join('\n');
}

/** The nested caller interface: `sites.status` becomes `sites: { status(input): Promise<…> }`. */
function callerTree(names) {
  const root = {};
  for (const name of names) {
    const parts = name.split('.');
    let node = root;
    for (const part of parts.slice(0, -1)) node = node[part] ??= {};
    node[parts.at(-1)] = name;
  }
  return root;
}

function callerLines(node, depth) {
  return Object.entries(node).flatMap(([key, value]) => {
    if (typeof value === 'string') {
      const input = `input: CoreInput<${literal(value)}>`;
      const answer = `Promise<CoreOutput<${literal(value)}>>`;
      const line = `${pad(depth)}${keyOf(key)}: (${input}) => ${answer};`;
      if (line.length <= WIDTH) return [line];
      return [`${pad(depth)}${keyOf(key)}: (`, `${pad(depth + 1)}${input},`, `${pad(depth)}) => ${answer};`];
    }
    return [`${pad(depth)}${keyOf(key)}: {`, ...callerLines(value, depth + 1), `${pad(depth)}};`];
  });
}

const HEADER = `// Generated by the engine's tools/core-contract.mjs from its core router. Do not edit.
// The input and output of every procedure of core over HTTP (\`/api/rpc/<procedure>\`).
// API version `;

const ERROR_TYPES = `/** How a client may treat a failure. */
export type CoreErrorCategory = CoreErrors['categories'][number];

/** The one error shape of core; \`code\` is stable, \`message\` is for people. */
export interface CoreError {
  code: string;
  message: string;
  category: CoreErrorCategory;
  retryable: boolean;
  fields?: { path: string; message: string }[];
}`;

/** The whole declaration file. */
export function declarations({ api, digest, procedures, errors }) {
  const names = Object.keys(procedures);
  const categories = errors.categories.map(literal).join(', ');
  return [
    `${HEADER}${api}, digest ${digest}.`,
    '',
    `export type CoreApi = ${api};`,
    '',
    '/** Every procedure: its kind, what it takes and what it answers. */',
    'export interface CoreProcedures {',
    names.map((name) => procedureEntry(name, procedures[name])).join('\n'),
    '}',
    '',
    'export type ProcedureName = keyof CoreProcedures;',
    "export type CoreInput<P extends ProcedureName> = CoreProcedures[P]['input'];",
    "export type CoreOutput<P extends ProcedureName> = CoreProcedures[P]['output'];",
    '',
    '/** A client of core: one function per procedure, nested by the words of its path. */',
    'export interface CoreCaller {',
    ...callerLines(callerTree(names), 1),
    '}',
    '',
    `interface CoreErrors {\n  categories: [\n    ${categories},\n  ];\n}`,
    '',
    ERROR_TYPES,
    '',
  ].join('\n');
}
