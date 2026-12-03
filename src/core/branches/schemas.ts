// The contracts of `branches.list` and `branches.history`.
//
// What the fields can hold: written by the engine: labels, hosts, release, selection and
// operation IDs, timestamps. Addresses built from the configuration (src/sites/branch-urls.ts).
// Free text, scrubbed in read-branches.ts: `sourceRevision`, whatever the frontend's Git reports.
import { z } from 'zod';

const retired = z.object({ operation: z.string(), at: z.string() }).nullable();

const branchRow = z.object({
  branch: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  generation: z.number(),
  selection: z.string(),
  codeRelease: z.string(),
  sourceRevision: z.string().nullable(),
  committedAt: z.string(),
  operation: z.string(),
  retired,
  host: z.string().nullable(),
  sequence: z.number().nullable(),
  previewUrl: z.string().nullable(),
  readableUrl: z.string().nullable(),
  siteBranchUrl: z.string().nullable(),
});

export const branchListInput = z.strictObject({ site: z.string().min(1) });
export const branchListSchema = z.array(branchRow);

export const branchHistoryInput = z.strictObject({ site: z.string().min(1), branch: z.string().min(1) });
export const branchHistorySchema = z.object({
  branch: z.string(),
  label: z.string(),
  exists: z.boolean(),
  retired: retired.default(null),
  previewUrl: z.string(),
  selections: z.array(z.object({
    selection: z.string(),
    generation: z.number(),
    codeRelease: z.string(),
    sourceRevision: z.string().nullable(),
    parent: z.string().nullable(),
    operation: z.object({ id: z.string(), kind: z.string() }),
    createdAt: z.string(),
  })),
});

export type BranchList = z.output<typeof branchListSchema>;
export type BranchHistory = z.output<typeof branchHistorySchema>;
