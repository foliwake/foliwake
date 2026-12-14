// Data providers: what a data file a page links is, read once per page. The local provider reads the content folder
// (`page check`, `foliwake dev`); its link is the dev address `/media/<path>`. The publish provider (hashed addresses
// in the release) is built on the same checks.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { findExactFile } from '../content/local-path.js';
import { localMediaUrl } from '../content/media.js';
import { type Companion, companionsRecordOf, parseCompanions } from './companions.js';
import { readerOfFile } from './byte-reader.js';
import {
  type DataSettings,
  type FileFormat,
  type FileKind,
  type FileKindId,
  fileContentType,
  formatOf,
  kindFor,
} from './kinds.js';
import { COMPANION_MAX_BYTES, COMPANIONS_RECORD_MAX_BYTES, megabytes } from './limits.js';
import { type BlobLookup, findPointerFile, resolvePointed } from './pointed.js';
import type { Pointer } from './pointer.js';
import { limitOf, tooLargeProblem } from './size-limits.js';

/** A companion file as described: its size too. */
export interface DescribedCompanion extends Companion {
  bytes: number;
}

export interface DescribedData {
  ok: true;
  /** The data file, content-root-relative. */
  source: string;
  url: string;
  kind: FileKindId;
  contentType: string;
  bytes: number;
  /** GeoJSON only: how many features the file holds. */
  features?: number;
  /** The companion record (content-root-relative), when the data file has one. */
  record: string | null;
  companions: DescribedCompanion[];
  /** Only when a pointer file (`<source>.ptr`) stands for the file: the blob it names (file-layer §4). */
  pointer?: Pointer;
}

export type DataFailure = { ok: false; code: string; message: string; fix: string };

export type DataDescription = DescribedData | DataFailure;

export interface DataProvider {
  /** `label`: how a message names the file (the link as written); absent: the path. */
  describe(relativePath: string, label?: string): Promise<DataDescription>;
}

/** The local provider; with `blobs` (a sync) a pointer's blob is looked for in the site's store. */
export function createLocalDataProvider(options: {
  contentRoot: string;
  settings: DataSettings;
  blobs?: BlobLookup | undefined;
}): DataProvider {
  const { contentRoot, settings, blobs = null } = options;
  return {
    describe: (relativePath, label = JSON.stringify(relativePath)) =>
      describeData({ contentRoot, settings, relativePath, label, blobs }, localMediaUrl(relativePath)),
  };
}

interface DataFile {
  contentRoot: string;
  settings: DataSettings;
  relativePath: string;
  label: string;
  /** Where a pointer's blob is looked for (preview, publish); absent: no store (check, dev, a sync's render). */
  blobs?: BlobLookup | null;
}

/** What a data file's bytes are, before its companions: from the file itself or from its pointer. */
type DescribedBytes = { ok: true; bytes: number; features?: number; pointer?: Pointer } | DataFailure;

/** Reads and checks one data file (or its pointer) and its companions; `url` is the link the page gets. */
export async function describeData(file: DataFile, url: string): Promise<DataDescription> {
  const extension = path.posix.extname(file.relativePath).toLowerCase();
  const kind = kindFor(extension, file.settings);
  const format = kind && formatOf(kind, extension);
  if (kind === null || format === null) return missing(file.label);
  const bytes = await describeBytes(file, kind, format);
  if (!bytes.ok) return bytes;
  const companions = await describeCompanions(file.contentRoot, file.relativePath);
  if (!companions.ok) return companions;
  return described(file, url, { kind, extension, bytes, companions });
}

function described(
  file: DataFile,
  url: string,
  found: { kind: FileKind; extension: string; bytes: DescribedBytes & { ok: true }; companions: CompanionsListed },
): DescribedData {
  const { kind, extension, bytes, companions } = found;
  const features = bytes.features === undefined ? {} : { features: bytes.features };
  const pointer = bytes.pointer === undefined ? {} : { pointer: bytes.pointer };
  return {
    ok: true,
    source: file.relativePath,
    url,
    kind: kind.id,
    contentType: fileContentType(extension),
    bytes: bytes.bytes,
    ...features,
    record: companions.record,
    companions: companions.list,
    ...pointer,
  };
}

// The pointer when the path has one (file-layer §4, rule 1), else the real file (rule 2).
async function describeBytes(file: DataFile, kind: FileKind, format: FileFormat): Promise<DescribedBytes> {
  const { contentRoot, settings, relativePath, label } = file;
  const pointerFile = await findPointerFile(contentRoot, relativePath);
  if (pointerFile !== null) {
    const request = { contentRoot, settings, relativePath, label, kind, format, blobs: file.blobs ?? null };
    const pointed = await resolvePointed(request, pointerFile);
    if (!pointed.ok) return pointed;
    const features = pointed.features === undefined ? {} : { features: pointed.features };
    return { ok: true, bytes: pointed.pointer.bytes, pointer: pointed.pointer, ...features };
  }
  return describeRealFile(file, kind, format);
}

async function describeRealFile(file: DataFile, kind: FileKind, format: FileFormat): Promise<DescribedBytes> {
  const { contentRoot, settings, relativePath, label } = file;
  const found = await findExactFile(contentRoot, relativePath.split('/'));
  if (!found.ok) return missing(label);
  if (found.size > limitOf(kind, settings).maxBytes) {
    return { ok: false, ...tooLargeProblem(kind, settings, label, found.size) };
  }
  const checked = await checkFile(found.realPath, found.size, format, label);
  if (!checked.ok) return { ok: false, code: checked.code, message: checked.message, fix: checked.fix };
  return { ok: true, bytes: found.size, ...(checked.features === undefined ? {} : { features: checked.features }) };
}

// The format's check over only what it reads of the file: its head, or the whole file.
async function checkFile(realPath: string, size: number, format: FileFormat, label: string) {
  const reader = await readerOfFile(realPath, size, format);
  if (reader !== null) return format.check(reader, label);
  const fix = 'Save the file again and repeat; it changed while it was read.';
  return {
    ok: false as const,
    code: 'CONTENT_DATA_INVALID' as const,
    message: `${label} changed while it was read.`,
    fix,
  };
}

function missing(label: string): DataFailure {
  const fix = 'Check the file name, its folder and its exact letter case.';
  return { ok: false, code: 'CONTENT_DATA_NOT_FOUND', message: `Data file ${label} was not found.`, fix };
}

type CompanionsListed = { ok: true; record: string | null; list: DescribedCompanion[] };
type CompanionsFound = CompanionsListed | DataFailure;

// The record next to the data file, when there is one, and every file it names.
async function describeCompanions(contentRoot: string, dataFile: string): Promise<CompanionsFound> {
  const record = companionsRecordOf(dataFile);
  const found = await findExactFile(contentRoot, record.split('/'));
  if (!found.ok && found.problem === 'missing' && !found.near) return { ok: true, record: null, list: [] };
  const shown = JSON.stringify(path.posix.basename(record));
  if (!found.ok) return companionFailure(`${shown} cannot be read.`, 'Make it a regular file next to the data file.');
  if (found.size > COMPANIONS_RECORD_MAX_BYTES) {
    const limit = `${COMPANIONS_RECORD_MAX_BYTES / 1024} KB`;
    return companionFailure(`${shown} is larger than ${limit}.`, 'List only the companion files in it.');
  }
  const parsed = parseCompanions(await readFile(found.realPath), dataFile);
  if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message, fix: parsed.fix };
  const list: DescribedCompanion[] = [];
  for (const companion of parsed.companions) {
    const described = await describeCompanion(contentRoot, companion, shown);
    if (!described.ok) return described;
    list.push(described.companion);
  }
  return { ok: true, record, list };
}

type CompanionFound = { ok: true; companion: DescribedCompanion } | DataFailure;

async function describeCompanion(contentRoot: string, companion: Companion, record: string): Promise<CompanionFound> {
  const file = JSON.stringify(path.posix.basename(companion.name));
  const found = await findExactFile(contentRoot, companion.name.split('/'));
  if (!found.ok) {
    const near = found.problem === 'missing' && found.near ? ` (the name on disk is "${found.near}")` : '';
    return companionFailure(
      `${record} names ${file}, which was not found${near}.`,
      'Build the data again, or remove the entry.',
    );
  }
  if (found.size > COMPANION_MAX_BYTES) {
    const limit = `a companion file can be at most ${megabytes(COMPANION_MAX_BYTES)}`;
    const message = `${file} is ${megabytes(found.size)}; ${limit}.`;
    const fix = 'Simplify the data before building the companion file, or split the layer.';
    return { ok: false, code: 'CONTENT_DATA_TOO_LARGE', message, fix };
  }
  return { ok: true, companion: { ...companion, bytes: found.size } };
}

function companionFailure(message: string, fix: string): DataFailure {
  return { ok: false, code: 'CONTENT_DATA_COMPANION', message, fix };
}
