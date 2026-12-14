// Where a page's media references land in the snapshot (acquire-page.ts). Each name belongs to one of six classes,
// each with its own path rule: an image (the content rules, as always); and, only when the site's data setting is
// on, a data file (a data link's path), the pointer file that stands for one (`<data link's path>.ptr`,
// file-layer §4), its companion record (`<accepted data file>.companions.json`), a companion file (a prepared kind
// the accepted record names) and the narration sidecar of an accepted MP3 (`<accepted .mp3>.source.json`,
// src/content/narration.ts). Anything else is refused, as before.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { dataReferencePath } from '../content/data-reference.js';
import { relativeSegments } from '../content/local-path.js';
import { imageReferencePath } from '../content/media.js';
import { NARRATION_SOURCE_SUFFIX, isNarrationSidecar } from '../content/narration.js';
import { COMPANIONS_SUFFIX, parseCompanions } from '../files/companions.js';
import { type DataSettings, dataSettingsOfExtensions } from '../files/kinds.js';
import { POINTER_SUFFIX, pointerPathOf } from '../files/pointer.js';
import { preparedKindOfFile } from '../files/prepared.js';

/** The source-relative path a media name lands at, or null when no class takes it. */
export type MediaTargetOf = (name: string) => Promise<string | null>;

interface PageMedia {
  filesDir: string;
  sourceFile: string;
  settings: DataSettings;
  /** Data files and records accepted so far on this page (records are written before their companions). */
  data: Set<string>;
  records: Set<string>;
}

/** The target rule of one page; `dataExtensions` absent: images only. */
export function mediaTargets(filesDir: string, document: string, dataExtensions?: readonly string[]): MediaTargetOf {
  const sourceFile = path.join(filesDir, ...document.split('/'));
  const imageOf = (name: string) => imageReferencePath({ contentRoot: filesDir, sourceFile, reference: name });
  if (!dataExtensions) return async (name) => imageOf(name);
  const settings = dataSettingsOfExtensions(dataExtensions);
  const page: PageMedia = { filesDir, sourceFile, settings, data: new Set(), records: new Set() };
  return async (name) => imageOf(name) ?? dataTarget(page, name);
}

// A record of an accepted data file first: with `.json` in `data.allow` it would otherwise pass as a data file.
async function dataTarget(page: PageMedia, name: string): Promise<string | null> {
  const { filesDir, sourceFile, settings } = page;
  const target = lexicalTarget(page, name);
  if (target !== null && isAcceptedRecord(page, target)) {
    page.records.add(target);
    return target;
  }
  if (target !== null && isAcceptedSidecar(page, target)) return target;
  const pointed = target === null ? null : pointedData(page, name, target);
  if (pointed !== null) {
    page.data.add(pointed);
    return target;
  }
  const data = dataReferencePath({ contentRoot: filesDir, sourceFile, reference: name }, settings);
  if (data !== null) {
    page.data.add(data);
    return data;
  }
  return target !== null && (await isNamedCompanion(page, target)) ? target : null;
}

// The data path a pointer name stands for, when the name without `.ptr` is a data link's path; null otherwise.
function pointedData(page: PageMedia, name: string, target: string): string | null {
  if (!target.endsWith(POINTER_SUFFIX) || !name.endsWith(POINTER_SUFFIX)) return null;
  const reference = name.slice(0, -POINTER_SUFFIX.length);
  const data = dataReferencePath({ contentRoot: page.filesDir, sourceFile: page.sourceFile, reference }, page.settings);
  return data !== null && pointerPathOf(data) === target ? data : null;
}

// The source-relative path a name resolves to by the path rules, hidden names refused; null when unusable.
function lexicalTarget(page: PageMedia, name: string): string | null {
  const lexical = relativeSegments(page.filesDir, page.sourceFile, name);
  if (!lexical.ok || lexical.segments.some((segment) => segment.startsWith('.'))) return null;
  return lexical.segments.join('/');
}

function isAcceptedRecord(page: PageMedia, target: string): boolean {
  return target.endsWith(COMPANIONS_SUFFIX) && page.data.has(target.slice(0, -COMPANIONS_SUFFIX.length));
}

function isAcceptedSidecar(page: PageMedia, target: string): boolean {
  return isNarrationSidecar(target) && page.data.has(target.slice(0, -NARRATION_SOURCE_SUFFIX.length));
}

// A prepared kind that an accepted record of this page (already in the snapshot) names.
async function isNamedCompanion(page: PageMedia, target: string): Promise<boolean> {
  if (preparedKindOfFile(path.posix.basename(target)) === null) return false;
  for (const record of page.records) {
    const bytes = await readFile(path.join(page.filesDir, ...record.split('/'))).catch(() => null);
    if (bytes === null) continue;
    const parsed = parseCompanions(bytes, record.slice(0, -COMPANIONS_SUFFIX.length));
    if (parsed.ok && parsed.companions.some((companion) => companion.name === target)) return true;
  }
  return false;
}
