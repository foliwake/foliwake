// Publisher workspaces whose committed site code has templates.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { git } from '../publish/helpers.js';

export const LESSON = { label: 'Lesson', paths: ['/lessons/**'] };

export function lessonPage(extra = '', { id = 'lesson-one', pagePath = '/lessons/one', template = 'lesson', body = '# One\n' } = {}) {
  const templateLine = template === null ? '' : `template: ${template}\n`;
  return `---\nid: ${id}\npath: ${pagePath}\ntitle: One\n${templateLine}${extra}---\n\n${body}`;
}

/** Writes templates/<name>/ (assets: { css, js } as file text). */
export async function writeTemplate(ws, name, definition, assets = {}) {
  const folder = path.join(ws, 'templates', name);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, `${name}.json`), JSON.stringify(definition));
  if (assets.css !== undefined) await writeFile(path.join(folder, `${name}.css`), assets.css);
  if (assets.js !== undefined) await writeFile(path.join(folder, `${name}.js`), assets.js);
}

export async function removeTemplate(ws, name) {
  await rm(path.join(ws, 'templates', name), { recursive: true, force: true });
}

/** Commits the code roots and prepares a code release; returns its ID. */
export async function prepareCode(publisher, ws) {
  git(ws, 'add', '-A', '--', 'components', 'scripts', 'styles');
  git(ws, 'add', '-A', '--ignore-errors', '--', 'templates');
  git(ws, 'commit', '-q', '--allow-empty', '-m', 'code');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  if (!prepared.codeRelease) throw new Error(`prepare failed: ${JSON.stringify(prepared)}`);
  return prepared.codeRelease;
}

/** Prepares and promotes the workspace's code, which must succeed; returns its ID. */
export async function promoteCode(publisher, ws) {
  const id = await prepareCode(publisher, ws);
  const promoted = await publisher.promoteCode({ codeRelease: id, requestedBy: 'test' });
  if (!['committed', 'done'].includes(promoted.state)) throw new Error(`promote failed: ${JSON.stringify(promoted)}`);
  return id;
}
