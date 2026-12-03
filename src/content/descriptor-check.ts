// Validates components/components.json for page checks (contract §8.1).
// The rules live in src/shared/descriptor.js (also used for code releases);
// this wrapper supplies working-directory file access.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Diagnostic } from './diagnostics.js';
import { readSiteCode } from './site-code.js';
import { DESCRIPTOR_PATH, validateDescriptor } from '@foliwake/release-formats/descriptor';

// The descriptor text of a working directory: the hand-written file, else the one the
// engine generates from the block folders; null when there is neither.
async function descriptorText(cwd: string): Promise<{ text: string | null; generated: boolean }> {
  if (await isFile(path.join(cwd, DESCRIPTOR_PATH))) return { text: await readFile(path.join(cwd, DESCRIPTOR_PATH), 'utf8'), generated: false };
  const site = await readSiteCode(cwd);
  return { text: site.descriptor ? JSON.stringify(site.descriptor) : null, generated: true };
}

async function isFile(absolutePath: string): Promise<boolean> {
  try {
    return (await stat(absolutePath)).isFile();
  } catch {
    return false;
  }
}

export async function checkDescriptor({ cwd, htmlContract, schemaNames }: { cwd: string; htmlContract: number; schemaNames: readonly string[] }): Promise<Diagnostic[]> {
  const descriptor = await descriptorText(cwd);
  return validateDescriptor({
    readText: async () => {
      if (descriptor.text === null) throw Object.assign(new Error('no descriptor'), { code: 'ENOENT' });
      return descriptor.text;
    },
    hasFile: (relative) => isFile(path.join(cwd, relative)),
    htmlContract,
    // A generated descriptor lists only the site's own block folders; built-ins are then
    // required only where used (checkUsedComponents), not by the whole catalogue.
    schemaNames: descriptor.generated ? [] : schemaNames,
  });
}

/**
 * Components used by pages must be declared by the working-directory
 * descriptor (the same "used ⇒ declared" rule as publication, promotion and
 * preview serving). Catalogue components are always required by
 * checkDescriptor; this adds block-only components such as `question`, which
 * only sites that use them must declare. Nothing is reported when the
 * descriptor cannot be read (checkDescriptor reports that).
 */
export async function checkUsedComponents({ cwd, pages }: { cwd: string; pages: ReadonlyArray<{ file: string; components: readonly string[] }> }): Promise<Diagnostic[]> {
  let declared: Record<string, unknown>;
  try {
    const { text } = await descriptorText(cwd);
    if (text === null) return [];
    const parsed: unknown = JSON.parse(text);
    const components = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>).components : null;
    if (components === null || typeof components !== 'object' || Array.isArray(components)) return [];
    declared = components as Record<string, unknown>;
  } catch {
    return [];
  }
  const diagnostics: Diagnostic[] = [];
  for (const page of pages) {
    for (const name of page.components) {
      if (Object.hasOwn(declared, name)) continue;
      diagnostics.push({
        code: 'CODE_COMPONENT_NOT_DECLARED',
        severity: 'error',
        file: page.file,
        line: 1,
        column: 1,
        component: name,
        field: null,
        message: `The page uses component "${name}", but ${DESCRIPTOR_PATH} does not declare it; this page cannot be previewed or published with this frontend.`,
        fix: `Add "${name}": {"css": …, "js": …} to ${DESCRIPTOR_PATH} with its assets, or remove the component from the page.`,
      });
    }
  }
  return diagnostics;
}
