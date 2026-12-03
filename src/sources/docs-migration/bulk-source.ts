// `foliwake drive to-docs --tree … --path-prefix /v2`: the new tree is read by a SECOND source, beside the one
// that reads the Markdown tree. The second source has the same rules with every page
// path under the prefix (`/lessons/ge/…` → `/v2/lessons/ge/…`) and owns only the prefix, so the two sources never
// claim the same address and the Markdown pages stay live while the documents are checked in the preview.
// This file writes that source for the owner to add: `<id>.source.json` (the whole source, with a placeholder
// for the new folder's ID) and `<id>.mappings.json` (its rules, for `foliwake source add --mappings`).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** What the new source is called and where its pages go. */
export interface DocsSourcePlan {
  /** the new source's ID (`lessons-docs`) */
  id: string;
  /** the path every page of the new source starts with (`/v2`) */
  prefix: string;
  /** the folder below the new root the pages are in (the source's `subfolder`, e.g. `Georgia`) */
  subfolder: string;
}

/** The files written and the commands that add the source. */
export interface DocsSourceFiles {
  source: string;
  mappings: string;
  commands: string[];
}

type Rule = Record<string, unknown> & { path?: unknown };

const PREFIX = /^(?:\/[a-z0-9][a-z0-9-]*)+$/;
const FOLDER_PLACEHOLDER = '<ID of the new folder>';
const DEFAULT_KEY = 'FOLIWAKE_GOOGLE_SA_KEY';

/** Why a path prefix cannot be used (null: it can): `/v2`, `/next/docs` — lower case, no trailing slash. */
export function prefixProblem(prefix: string): string | null {
  if (PREFIX.test(prefix)) return null;
  return `--path-prefix ${JSON.stringify(prefix)}: write a path such as /v2 (lower-case letters, digits and "-", no "/" at the end)`;
}

/** The rule list of a mappings file: a list of rules, or a source object (`site show --json`) with them. */
export function ruleListOf(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const list = (raw as { mappings?: unknown } | null)?.mappings;
  if (Array.isArray(list)) return list;
  throw new Error('the mappings file: a list of rules, or a source object with "mappings"');
}

/** The rules with every page path under `prefix`; `ignore` rules and rules without a path are kept as they are. */
export function prefixedRules(rules: readonly unknown[], prefix: string): unknown[] {
  return rules.map((rule) => {
    const { path: pagePath } = (rule ?? {}) as Rule;
    if (typeof pagePath !== 'string') return rule;
    return { ...(rule as Rule), path: `${prefix}${pagePath}` };
  });
}

/** The source object the owner adds: the old source's connection settings, the new folder, `docs: read`. */
export function docsSourceOf(raw: unknown, plan: DocsSourcePlan): Record<string, unknown> {
  const old = (Array.isArray(raw) ? {} : (raw ?? {})) as Record<string, unknown>;
  const settings = (old.settings ?? {}) as Record<string, unknown>;
  const credentials = (old.credentials ?? { serviceAccountKey: DEFAULT_KEY }) as Record<string, unknown>;
  const name = typeof old.displayName === 'string' ? `${old.displayName} (Google Docs)` : `${plan.id} (Google Docs)`;
  return {
    id: plan.id,
    displayName: name,
    plugin: 'google-drive-markdown',
    owns: [plan.prefix],
    settings: {
      auth: settings.auth ?? 'service-account',
      folderId: FOLDER_PLACEHOLDER,
      subfolder: plan.subfolder,
      identity: 'file-id',
      docs: 'read',
    },
    credentials,
    mappings: prefixedRules(ruleListOf(raw), plan.prefix),
  };
}

/** Writes `<id>.source.json` and `<id>.mappings.json` into `out`; returns them and the commands to run. */
export async function writeDocsSource(out: string, raw: unknown, plan: DocsSourcePlan): Promise<DocsSourceFiles> {
  const source = docsSourceOf(raw, plan);
  await mkdir(out, { recursive: true });
  const files = { source: path.join(out, `${plan.id}.source.json`), mappings: path.join(out, `${plan.id}.mappings.json`) };
  await writeFile(files.source, `${JSON.stringify(source, null, 2)}\n`);
  await writeFile(files.mappings, `${JSON.stringify(source.mappings, null, 2)}\n`);
  return { ...files, commands: commandsOf(source, files.mappings) };
}

/** `foliwake source add` with the source's settings, then `site set` for what `source add` has no flag for. */
function commandsOf(source: Record<string, unknown>, mappings: string): string[] {
  const settings = source.settings as Record<string, string>;
  const key = (source.credentials as Record<string, string>).serviceAccountKey ?? DEFAULT_KEY;
  const add = [
    'foliwake source add --site <site>',
    `--id ${source.id}`,
    `--owns ${(source.owns as string[])[0]}`,
    `--folder "${FOLDER_PLACEHOLDER}"`,
    `--subfolder "${settings.subfolder}"`,
    '--identity file-id',
    `--key ${key}`,
    `--display-name "${source.displayName}"`,
    `--mappings "${mappings}"`,
  ].join(' ');
  return [add, `foliwake site set --site <site> sources.<index of ${source.id}>.settings.docs read`];
}
