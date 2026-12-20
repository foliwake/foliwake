// `sources.push`: the pages of a project folder, sent by the CLI to a `cli-push` source. The answer is the sync operation of that push.
import path from 'node:path';

import { tableFormatOf } from '@foliwake/tabular-core';
import { z } from 'zod';

import { DATA_KINDS, extensionsOf } from '../../files/kinds.js';
import { POINTER_SUFFIX } from '../../files/pointer.js';

import { idempotencyKeySchema } from '../operations/schemas.js';

/** A source-relative path of a page or an image: `/`-separated names, none hidden, none climbing. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const PAGE_OR_IMAGE = /\.(md|png|jpe?g|gif|webp|avif)$/i;

/**
 * The extensions of the files a page brings besides images (file-layer slice 4d, cli-push carries files): every data
 * kind's, `.json` of companion records and narration sidecars, `.zip` of companion files, and `.ptr` of pointer files.
 * Whether the site takes them is decided when the push is read (its `files` setting), as for any source.
 */
const DATA_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...DATA_KINDS.flatMap(extensionsOf),
  '.json',
  '.zip',
  POINTER_SUFFIX,
]);

/**
 * Table files a site's collections may name (`.csv`, `.json`, `.jsonl`; structured-content.md §5.4): kept in the
 * push whatever the site's `files` setting says, read by the sync as raw tables, never served.
 */
const isPushedFile = (value: string): boolean =>
  PAGE_OR_IMAGE.test(value) ||
  DATA_FILE_EXTENSIONS.has(path.posix.extname(value).toLowerCase()) ||
  tableFormatOf(value) !== null;

const isPushedPath = (value: string): boolean => {
  const segments = value.split('/');
  return segments.length <= 16 && segments.every((segment) => SEGMENT.test(segment) && segment !== '..');
};

export const pushedPath = z
  .string()
  .max(400)
  .refine((value) => isPushedPath(value) && isPushedFile(value));

/** At most 700 KB of base64 in all: the API takes 1 MB per request. */
export const MAX_PUSH_BASE64 = 700_000;

export const pushInput = z
  .strictObject({
    site: z.string().min(1),
    source: z.string().min(1),
    files: z.array(z.strictObject({ path: pushedPath, data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/) })).max(2000),
    /** The snapshot the caller saw selected (null: none yet); refused when another push or sync came first. */
    expect: z.strictObject({ selected: z.string().nullable() }),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .refine((input) => input.files.reduce((total, file) => total + file.data.length, 0) <= MAX_PUSH_BASE64, {
    message: 'too large',
  })
  .refine((input) => new Set(input.files.map((file) => file.path.toLowerCase())).size === input.files.length, {
    message: 'duplicate path',
  });
