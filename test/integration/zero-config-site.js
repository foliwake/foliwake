// A zero-config site for `foliwake dev --remote` tests: site.yaml `blocks`, one block folder and one
// page template, and no components/components.json (the engine generates the descriptor, as a code
// release does). The loader and the global stylesheet are the project's own.
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PROJECT_ROOT } from './helpers.js';

export const BLOCKS = { entry: 'scripts/blocks.js', contract: 2, eventPrefix: 'demo' };
export const SITE_YAML = 'version: 1\nblocks:\n  entry: scripts/blocks.js\n  contract: 2\n  eventPrefix: demo\n';

const FILES = {
  'site.yaml': SITE_YAML,
  'scripts/blocks.js': 'export {};\n',
  'components/goals/goals.json': JSON.stringify({ fields: [{ name: 'text', type: 'text' }] }),
  'components/goals/goals.css': '[data-component="goals"] { --goals-test: local-block-css; }\n',
  'components/goals/goals.js': "export default function init(root) {\n  root.dataset.goalsInit = 'yes';\n}\n",
  'templates/lesson/lesson.json': JSON.stringify({ label: 'Lesson' }),
  'templates/lesson/lesson.css': 'html[data-template="lesson"] { --template-test: local-template-css; }\n',
  'templates/lesson/lesson.js': "document.documentElement.dataset.templateScript = 'ran';\n",
};

/** The remote body of a lesson page that uses the goals block. */
export const LESSON_BODY = '<h1>Lesson</h1>\n<section data-component="goals"><p>Goal one</p></section>';

/** Creates the site in a temporary folder; `remove()` deletes it. */
export async function createZeroConfigSite() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-zero-config-'));
  for (const dir of ['scripts', 'styles']) {
    await cp(path.join(PROJECT_ROOT, dir), path.join(cwd, dir), { recursive: true });
  }
  for (const [file, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await writeFile(path.join(cwd, file), text);
  }
  return {
    cwd,
    write: (relative, text) => writeFile(path.join(cwd, relative), text),
    delete: (relative) => rm(path.join(cwd, relative), { force: true }),
    remove: () => rm(cwd, { recursive: true, force: true }),
  };
}
