// `sources.push`: the pages of a project folder, sent by the CLI to a `cli-push` source. The answer is the sync operation of that push.
import { z } from 'zod';

import { idempotencyKeySchema } from '../operations/schemas.js';

/** A source-relative path of a page or an image: `/`-separated names, none hidden, none climbing. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const PUSHED_FILE = /\.(md|png|jpe?g|gif|webp|avif)$/i;
export const pushedPath = z.string().max(400).refine((value) => value.split('/').length <= 16 && value.split('/').every((segment) => SEGMENT.test(segment) && segment !== '..') && PUSHED_FILE.test(value));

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
  .refine((input) => input.files.reduce((total, file) => total + file.data.length, 0) <= MAX_PUSH_BASE64, { message: 'too large' })
  .refine((input) => new Set(input.files.map((file) => file.path.toLowerCase())).size === input.files.length, { message: 'duplicate path' });
