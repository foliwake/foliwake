// `foliwake blocks new <name>`: the files of a new block, checked with the same
// reading as `page check` and `code prepare` (content/site-code.ts) before
// anything is written. Existing files are never replaced.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { NAME, SECTION_METADATA_BLOCK } from '../content/pack.js';
import { type CodeTree, directoryTree, siteCodeOf } from '../content/site-code.js';
import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import { starterFile } from 'create-foliwake/starters';

import { DEFINITION_SCHEMA_REF, writeLocalSchema } from './site-kit.js';
import { writeBlockTypes } from './types.js';

export type BlockKind = 'html' | 'js' | 'react';

export class ScaffoldError extends Error {}

export interface ScaffoldResult {
  /** written files, relative to the code folder */
  files: string[];
  /** the schema for editors, relative to the code folder */
  schema: string;
  /** the type declarations for editors (.foliwake/types/), relative to the code folder */
  types: string[];
  /** problems of other site code found by the check (the new block has none) */
  otherProblems: string[];
}

const labelOf = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1).replace(/-/g, ' ');

// One JSON object on one line, spaced like the starters: { "name": "title", "level": 3 }.
const inline = (value: unknown): string => JSON.stringify(value).replace(/([{,])"/g, '$1 "').replace(/":/g, '": ').replace(/(?<=[^{ ])\}/g, ' }');

function definition(name: string, kind: BlockKind): string {
  const fields = [
    { name: 'title', type: 'heading', level: 3, min: 0, label: { en: 'Title' } },
    { name: 'text', type: 'text', min: 1, max: null, label: { en: 'Text' } },
  ];
  // The --js block's button labels (ctx.t) and its event, for the generated types.
  const script = kind === 'js' ? `,\n  "ui": ${inline({ en: { hide: 'Hide', show: 'Show' } })},\n  "events": { "toggle": ${inline({ detail: { hidden: 'boolean', title: 'string' } })} }` : '';
  return `{\n  "$schema": ${JSON.stringify(DEFINITION_SCHEMA_REF)},\n  "label": ${inline({ en: labelOf(name) })},\n  "fields": [\n${fields.map((field) => `    ${inline(field)}`).join(',\n')}\n  ]${script}\n}\n`;
}

function stylesheet(name: string, kind: BlockKind): string {
  const collapsed = kind === 'js' ? `\n\n    &[data-collapsed] > [data-field="text"] { display: none; }` : '';
  return `/* ${name}: ${labelOf(name)}. Fields: ${name}.json; examples: ${name}.example.md.
   HTML: <div data-component="${name}" class="${name}">[<h3 data-field="title">]<div data-field="text"><p>…</p></div></div>
   Every rule is in @layer blocks and under [data-component="${name}"], so it styles only this
   block; colours and spacing come from the site's variables (styles/styles.css), with fallbacks. */

@layer blocks {
  [data-component="${name}"] {
    margin-block: var(--space, 1rem);
    padding: var(--space, 1rem);
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius, 0.75rem);
    background: var(--color-surface, transparent);

    & [data-field="title"] {
      margin: 0 0 0.5rem;
      font-size: 1.05rem;
    }

    & [data-field="text"] > p:last-child { margin-bottom: 0; }${collapsed}
  }
}
`;
}

/** The vendored React of `foliwake create --react`, relative to the code folder; a `--react` block uses it when present. */
export const VENDORED_REACT = 'scripts/vendor/react.js';
/** The React view of block-kit's ctx.mount that `--react` blocks import (create-foliwake's react starter). */
export const REACT_VIEW = 'scripts/react-view.js';

/** The React view a project made with `create --react` has: create-foliwake's react starter file. */
async function reactViewSource(): Promise<string> {
  return (await starterFile('react', REACT_VIEW)).toString('utf8');
}

function script(name: string, kind: BlockKind, vendoredReact: boolean): string {
  if (kind === 'react') {
    const component = labelOf(name).replace(/[^A-Za-z0-9]/g, '');
    const source = vendoredReact
      ? `// React: the shell's own when it gives one (host.has('react'): a React or Next app), else the
// vendored ${VENDORED_REACT} of this project (no npm, no build step), loaded only then.`
      : `// React: given by the shell as host.react ({createElement, createRoot}, host.has('react')); without it the
// authored HTML stays as it is. (\`foliwake create --react\` vendors React in ${VENDORED_REACT};
// a block made with it there loads that instead.)`;
    const react = vendoredReact ? `ctx.host?.has?.('react') ? ctx.host.react : await import('../../${VENDORED_REACT}')` : `ctx.host?.has?.('react') ? ctx.host.react : null`;
    return `// ${name}: renders the block with React, from its fields, through block-kit's ctx.mount and the
// React view of ${REACT_VIEW}.
${source}
// The component is exported too, so a React app can render it from the fields itself
// (build-time import; website/guide/write-a-block.md). With a build step, write it in JSX.
import { defineBlock } from '@foliwake/block-kit';
import { reactView } from '../../${REACT_VIEW}';

/** The view as a React component, for a given createElement. */
export function create${component}(h) {
  return function ${component}({ title, text = [] }) {
    return h('div', null, title ? h('h3', null, title) : null, ...text.map((paragraph, index) => h('p', { key: index }, paragraph)));
  };
}

export default defineBlock('${name}', ${vendoredReact ? 'async ' : ''}(fields, ctx) => {
  const react = ${react};${vendoredReact ? '' : '\n  if (!react) return;'}
  ctx.mount(reactView(react, create${component}(react.createElement)), fields, { replace: true });
});
`;
  }
  return `// ${name}: a "Hide"/"Show" button for the text. The loader calls the block's init once per
// <div data-component="${name}">; defineBlock('${name}', …) makes it from the setup below, safe to
// call twice and disposed with the page. block-kit (the module \`foliwake\`, served by the engine
// and added to every code release): \`fields\` are the block's fields by name, ctx.state re-renders
// the view when it changes, ctx.t reads the labels of ${name}.json \`ui\`, ctx.emit sends a bubbling
// "block:<type>" event with the block's name and key.
import { defineBlock, html } from '@foliwake/block-kit';

export default defineBlock('${name}', ({ title = '' }, ctx) => {
  const hidden = ctx.state(false);
  ctx.effect(() => ctx.attrs(ctx.root, { 'data-collapsed': hidden.value }));
  ctx.render(() => html\`<button type="button" aria-expanded=\${!hidden.value} @click=\${() => {
    hidden.value = !hidden.value;
    ctx.emit('toggle', { hidden: hidden.value, title });
  }}>\${ctx.t(hidden.value ? 'show' : 'hide')}</button>\`);
});
`;
}

function example(name: string): string {
  return `# ${labelOf(name)}

A box with an optional title and some text, written as \`:::${name}\` … \`:::\` on a page.

<!-- example: Text only -->

:::${name}

The text of the block. It may have several paragraphs.

:::

<!-- example: With a title {#titled} -->

:::${name}

### A title

The title is optional.

A second paragraph.

:::
`;
}

/** The new block's files (path relative to the code folder → text). */
export function blockFiles(name: string, kind: BlockKind, withExample: boolean, { vendoredReact = false }: { vendoredReact?: boolean } = {}): Map<string, string> {
  const base = `components/${name}/${name}`;
  const files = new Map<string, string>([
    [`${base}.json`, definition(name, kind)],
    [`${base}.css`, stylesheet(name, kind)],
  ]);
  if (kind !== 'html') files.set(`${base}.js`, script(name, kind, vendoredReact));
  if (withExample) files.set(`${base}.example.md`, example(name));
  return files;
}

/** The code folder with `files` added (not written). */
function overlay(tree: CodeTree, name: string, files: ReadonlyMap<string, string>): CodeTree {
  return {
    ...tree,
    componentFolders: async () => [...new Set([...(await tree.componentFolders()), name])],
    isFile: async (relative) => files.has(relative) || (await tree.isFile(relative)),
    readText: async (relative) => files.get(relative) ?? (await tree.readText(relative)),
    readBytes: async (relative) => (files.has(relative) ? Buffer.from(files.get(relative)!) : await tree.readBytes(relative)),
  };
}

export async function scaffoldBlock({ codeRoot, name, kind, withExample }: { codeRoot: string; name: string; kind: BlockKind; withExample: boolean }): Promise<ScaffoldResult> {
  if (!NAME.test(name)) throw new ScaffoldError(`Invalid block name "${name}": use lowercase letters, digits and "-", starting with a letter (at most 32).`);
  if (name === SECTION_METADATA_BLOCK) throw new ScaffoldError(`"${name}" is reserved by the engine; choose another name.`);
  const tree = directoryTree(codeRoot);
  const files = blockFiles(name, kind, withExample, { vendoredReact: kind === 'react' && (await tree.isFile(VENDORED_REACT)) });
  // A --react block imports the project's React view; the first one adds it (an existing one is kept as it is).
  if (kind === 'react' && !(await tree.isFile(REACT_VIEW))) files.set(REACT_VIEW, await reactViewSource());
  const taken: string[] = [];
  for (const file of [...files.keys(), `components/${name}/${name}.js`]) if (await tree.isFile(file)) taken.push(file);
  if (taken.length) throw new ScaffoldError(`${[...new Set(taken)].join(', ')} already exist(s); nothing was written. Existing files are never replaced.`);
  const site = await siteCodeOf(overlay(tree, name, files), HTML_CONTRACT);
  const own = site.issues.filter((issue) => issue.file.startsWith(`components/${name}/`));
  if (own.length) throw new ScaffoldError(`The new block does not pass the engine's checks (please report this): ${own.map((i) => `${i.file}${i.pointer}: ${i.message}`).join('; ')}`);
  for (const file of files.keys()) await mkdir(path.dirname(path.join(codeRoot, ...file.split('/'))), { recursive: true });
  for (const [file, text] of files) await writeFile(path.join(codeRoot, ...file.split('/')), text, { flag: 'wx' });
  const schema = await writeLocalSchema(codeRoot);
  const types = await writeBlockTypes(codeRoot, site.pack);
  return { files: [...files.keys()], schema, types, otherProblems: site.issues.filter((issue) => !own.includes(issue)).map((i) => `${i.code} ${i.file}${i.pointer}: ${i.message}`) };
}
