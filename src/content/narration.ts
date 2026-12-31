// Narration staleness: an MP3 a page links may have a sidecar `<name>.mp3.source.json` holding the sha256 of the
// chapter text it was generated from. When the chapter text changes, `page check` warns (it never refuses): the
// narration should be generated again. The chapter text is the visible text of the page section that holds the
// link (`authoring: blocks-v3`, sections separated by `---`), or of the whole page when it has no sections: its
// text nodes in document order, joined by spaces, runs of white space made one space, trimmed. The warning shows
// the current hash, so a script can write it into the sidecar without computing it the same way.
//
//   { "schema": "narration-source/1", "sha256": "<64 lowercase hex>" }
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Nodes, Root, RootContent } from 'mdast';

import type { FolderNames } from '../shared/folder-names.js';
import { findExactFile } from './local-path.js';
import type { SectionLayout } from './sections.js';

export const NARRATION_SOURCE_SUFFIX = '.source.json';
export const NARRATION_SCHEMA = 'narration-source/1';

/** The narration sidecar of an MP3 (content-root- or source-relative). */
export function narrationSidecarOf(audio: string): string {
  return `${audio}${NARRATION_SOURCE_SUFFIX}`;
}

/** Whether a path names an MP3's narration sidecar (`<name>.mp3.source.json`, any letter case of `.mp3`). */
export function isNarrationSidecar(file: string): boolean {
  if (!file.endsWith(NARRATION_SOURCE_SUFFIX)) return false;
  return file.slice(0, -NARRATION_SOURCE_SUFFIX.length).toLowerCase().endsWith('.mp3');
}
/** The largest narration sidecar read. */
export const SIDECAR_MAX_BYTES = 4 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

/** The chapter a link sits in: its name for a message (section id, else its heading) and its text's hash. */
export interface Chapter {
  name: string;
  sha256: string;
}

export interface NarrationProblem {
  /** A stale or unreadable record is a warning; a sidecar over SIDECAR_MAX_BYTES an error, as in a sync. */
  code: 'CONTENT_DATA_NARRATION_STALE' | 'CONTENT_DATA_TOO_LARGE';
  message: string;
  fix: string;
}

/** The chapter of the top-level node at `offset` (its section, or the whole page). */
export function chapterAt(tree: Root, layout: SectionLayout | null, offset: number): Chapter {
  const sections = layout?.sections ?? [];
  const index = sectionIndexAt(sections, offset);
  const start = sections[index]?.startOffset ?? 0;
  const end = sections[index + 1]?.startOffset ?? Number.POSITIVE_INFINITY;
  const nodes = tree.children.filter((node) => isWithin(node, start, end));
  const sectionId = sections[index]?.properties.id;
  const name = typeof sectionId === 'string' ? sectionId : headingBefore(nodes, offset);
  return { name, sha256: sha256Hex(chapterText(nodes)) };
}

function sectionIndexAt(sections: SectionLayout['sections'], offset: number): number {
  let index = 0;
  while (index + 1 < sections.length && sections[index + 1].startOffset <= offset) index += 1;
  return index;
}

function isWithin(node: RootContent, start: number, end: number): boolean {
  const offset = node.position?.start.offset ?? 0;
  return offset >= start && offset < end;
}

/** The chapter text of these nodes, as the header comment defines it. */
export function chapterText(nodes: readonly Nodes[]): string {
  const words: string[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === 'text' || node.type === 'inlineCode') words.push(node.value);
    if ('children' in node) for (const child of node.children) visit(child as Nodes);
  };
  for (const node of nodes) visit(node);
  return words.join(' ').replace(/\s+/gu, ' ').trim();
}

// The text of the last heading before `offset` in these nodes (the chapter's title), else of the first one.
function headingBefore(nodes: readonly RootContent[], offset: number): string {
  const headings = nodes.filter((node) => node.type === 'heading');
  const before = headings.filter((node) => (node.position?.start.offset ?? 0) <= offset);
  const heading = before[before.length - 1] ?? headings[0];
  return heading ? chapterText([heading]) : 'this page';
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The problem of an MP3's sidecar against its chapter; null when it matches or the MP3 has no sidecar. */
export async function narrationProblem(
  { contentRoot, names }: { contentRoot: string; names?: FolderNames | undefined },
  audio: string,
  chapter: Chapter,
): Promise<NarrationProblem | null> {
  const sidecar = narrationSidecarOf(audio);
  const found = await findExactFile(contentRoot, sidecar.split('/'), names);
  if (!found.ok) return null;
  const shown = JSON.stringify(path.posix.basename(sidecar));
  const write = `write {"schema": "${NARRATION_SCHEMA}", "sha256": "${chapter.sha256}"} into ${shown}`;
  if (found.size > SIDECAR_MAX_BYTES) return oversizedSidecar(shown, found.size, write);
  const recorded = recordedHash(await readFile(found.realPath));
  const code = 'CONTENT_DATA_NARRATION_STALE';
  if (recorded === null) {
    const fix = `If the narration is current, ${write}.`;
    return { code, message: `${shown} is not a narration source record.`, fix };
  }
  if (recorded === chapter.sha256) return null;
  const narration = JSON.stringify(path.posix.basename(audio));
  const message = `The narration ${narration} was made from an older text of chapter "${chapter.name}".`;
  return { code, message, fix: `Regenerate the narration for chapter "${chapter.name}", then ${write}.` };
}

// The same limit and code as a sync (src/sources/data-helpers.ts dataMaxBytesOf): the record is refused.
function oversizedSidecar(shown: string, size: number, write: string): NarrationProblem {
  const limit = `a narration source record can be at most ${SIDECAR_MAX_BYTES / 1024} KB`;
  const message = `${shown} is ${size} bytes; ${limit}.`;
  return { code: 'CONTENT_DATA_TOO_LARGE', message, fix: `Keep only the record in it: ${write}.` };
}

function recordedHash(bytes: Uint8Array): string | null {
  try {
    const record: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (record === null || typeof record !== 'object') return null;
    const { schema, sha256 } = record as Record<string, unknown>;
    return schema === NARRATION_SCHEMA && typeof sha256 === 'string' && SHA256.test(sha256) ? sha256 : null;
  } catch {
    return null;
  }
}
