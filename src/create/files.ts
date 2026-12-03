// `foliwake create`: the files of a new project, from the starters shipped in
// the engine package (starters/, so the template version is the engine version).
// Layers: shared/, then minimal/, then the template's own folder, then the
// options (storybook/, react/); a later layer replaces a file of an earlier one.
// With React, the vendored React built with the engine (tools/build.mjs →
// dist/vendor/react/) is copied to scripts/vendor/: create downloads nothing. npm drops dotfiles such as
// .gitignore from a package, so they are stored as `_gitignore` and `_github/`.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG_FILE_NAME } from '../sites/config.js';
import { type TemplateName, localSiteId, packageName } from './options.js';

/** The engine package root (dist/create/ → ../..). */
const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const STARTERS_ROOT = path.join(ENGINE_ROOT, 'starters');
/** The vendored React of the engine build, and where a project gets it. */
const VENDOR_REACT_ROOT = path.join(ENGINE_ROOT, 'dist', 'vendor', 'react');
export const VENDOR_REACT_FILES: Readonly<Record<string, string>> = { 'react.js': 'scripts/vendor/react.js', 'react.LICENSE.txt': 'scripts/vendor/react.LICENSE.txt' };

const LAYERS: Readonly<Record<TemplateName, readonly string[]>> = {
  minimal: ['shared', 'minimal'],
  examples: ['shared', 'minimal', 'examples'],
};

const RENAMED: Readonly<Record<string, string>> = { _gitignore: '.gitignore', _github: '.github', _storybook: '.storybook' };

// `--storybook`: exact versions, at least two weeks old when chosen (2026-11-10). create never runs npm.
const STORYBOOK_PACKAGES = { '@storybook/html-vite': '10.6.3', storybook: '10.6.3', vite: '8.3.5' };

/** Files whose text has {{placeholders}}. */
const SUBSTITUTED = new Set(['README.md']);

export interface ProjectFile {
  /** Project-relative, with "/" */
  path: string;
  bytes: Buffer;
}

export interface ProjectInput {
  template: TemplateName;
  /** Absolute target folder (its base name names the package). */
  target: string;
  siteId: string | null;
  /** add starters/storybook/ and its npm packages */
  storybook?: boolean;
  /** add starters/react/ (a React block) and the vendored React in scripts/vendor/ */
  react?: boolean;
}

export async function engineVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(path.join(ENGINE_ROOT, 'package.json'), 'utf8')) as { version?: unknown };
  return typeof manifest.version === 'string' ? manifest.version : 'unknown';
}

async function layerFiles(layer: string): Promise<string[]> {
  const root = path.join(STARTERS_ROOT, layer);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
}

function projectPath(starterPath: string): string {
  const [first, ...rest] = starterPath.split('/');
  return [RENAMED[first] ?? first, ...rest].join('/');
}

function localConfig(id: string): string {
  // `dev` and `page check` read only the local folders; the storage is named because
  // the configuration format requires it (a local store, used only by `code prepare`).
  const site = {
    id,
    code: { root: '.', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-${id}` },
    stateDir: './.foliwake',
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
  };
  return `${JSON.stringify({ version: 1, sites: [site] }, null, 2)}\n`;
}

function packageJson(name: string, storybook: boolean): string {
  const manifest = {
    name,
    private: true,
    type: 'module',
    description: 'The frontend of a Foliwake site: blocks, styles and local sample pages.',
    scripts: {
      dev: 'foliwake dev --watch',
      check: 'foliwake page check',
      test: 'node --test "tests/*.test.mjs"',
      ...(storybook ? { stories: 'node .storybook/run.mjs', 'build-stories': 'foliwake blocks render && storybook build' } : {}),
    },
    ...(storybook ? { devDependencies: STORYBOOK_PACKAGES } : {}),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Every file of the new project, sorted by path. */
async function vendoredReact(): Promise<Array<[string, Buffer]>> {
  const files: Array<[string, Buffer]> = [];
  for (const [built, project] of Object.entries(VENDOR_REACT_FILES)) {
    const bytes = await readFile(path.join(VENDOR_REACT_ROOT, built)).catch((error: NodeJS.ErrnoException) => {
      throw new Error(`The vendored React of this engine is missing (${path.join(VENDOR_REACT_ROOT, built)}: ${error.code ?? error.message}); rebuild the engine (pnpm build).`);
    });
    files.push([project, bytes]);
  }
  return files;
}

export async function projectFiles({ template, target, siteId, storybook = false, react = false }: ProjectInput): Promise<ProjectFile[]> {
  const version = await engineVersion();
  const values: Record<string, string> = {
    name: path.basename(target),
    template,
    engineVersion: version,
    siteIdNote: siteId ? ` — this project was created for the site id \`${siteId}\`` : '',
    storybookNote: storybook ? ' Storybook shows them too: `npm install && npm run stories` (stories from `foliwake blocks render`, configuration in `.storybook/`).' : '',
    reactNote: react
      ? '\n\nReact is vendored: `scripts/vendor/react.js` is React and ReactDOM (production build, its MIT license in the file\'s header comment, which code releases keep, and in `scripts/vendor/react.LICENSE.txt`), shipped with Foliwake and committed with your code, so no npm install and no build step. The block `poll` renders with it through block-kit\'s `ctx.mount` and `scripts/react-view.js`; `foliwake blocks new <name> --react` writes a block that uses them. A shell that gives its own React (`host.has(\'react\')`: a React or Next app passing `react` in its host) is used instead.'
      : '',
  };
  const files = new Map<string, Buffer>();
  const layers = [...LAYERS[template], ...(storybook ? ['storybook'] : []), ...(react ? ['react'] : [])];
  for (const layer of layers) {
    for (const file of await layerFiles(layer)) {
      let bytes = await readFile(path.join(STARTERS_ROOT, layer, ...file.split('/')));
      if (SUBSTITUTED.has(file)) bytes = Buffer.from(bytes.toString('utf8').replace(/\{\{(\w+)\}\}/g, (all, key: string) => values[key] ?? all));
      files.set(projectPath(file), bytes);
    }
  }
  if (react) for (const [file, bytes] of await vendoredReact()) files.set(file, bytes);
  files.set(CONFIG_FILE_NAME, Buffer.from(localConfig(localSiteId(siteId, target))));
  files.set('package.json', Buffer.from(packageJson(packageName(target), storybook)));
  return [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([file, bytes]) => ({ path: file, bytes }));
}
