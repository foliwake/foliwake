// How the engine read `foliwake-backup.json` before its records named a commit and a position: the schema of
// src/server/backup/manifest.ts at commit 27abf9a1, as it was. It proves that such an engine still reads the
// archives of this one, so it never changes.
import { z } from 'zod';

import { SNAPSHOTS, isInside } from '../../../dist/server/backup/data-files.js';

const INSTANCE = '.instance';
const shown = z
  .string()
  .max(2000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/); // eslint-disable-line no-control-regex
const place = z.string().refine(isInside);
const databases = z
  .array(place.refine((rel) => rel.split('/')[0] !== SNAPSHOTS && rel.split('/')[0] !== INSTANCE))
  .refine((names) => new Set(names).size === names.length);
const engine = z.object({ version: shown, build: shown.nullable() });
const count = z.number().int().nonnegative();

export const manifestBeforePosition = z.object({
  version: z.literal(2),
  databases,
  madeAt: shown,
  engine,
  server: z.object({ engine, startedAt: shown, image: shown.nullable() }).nullable(),
  image: z.object({ ref: shown.nullable(), digest: shown.nullable() }),
  sites: z.array(z.looseObject({ id: shown })),
  discarded: z.array(z.object({ at: shown, reason: z.string() })),
  include: z
    .array(z.object({ path: shown, name: place }))
    .refine((files) => new Set(files.map(({ name }) => name)).size === files.length),
  totals: z.object({ files: count, bytes: count }),
  list: z.object({ size: count, sha256: z.string() }),
});
