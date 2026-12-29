// The contracts of `sources.list` and `sources.plugins`.
//
// What the fields can hold: written by the engine or checked when the configuration
// loads: IDs, states, counts, timestamps, plugin versions, owned paths. Free text,
// scrubbed in the helpers: revisions, display names, a plugin's unavailability by plan.
// A failure's own text never leaves: problems and reasons are fixed by what failed.
import { z } from 'zod';

export const sourceListInput = z.strictObject({ site: z.string().min(1) });

const source = z.object({
  id: z.string(),
  plugin: z.string(),
  displayName: z.string(),
  status: z.string(),
  problem: z.string().nullable(),
  owns: z.array(z.string()),
  enabled: z.boolean(),
  mode: z.string(),
  selected: z.object({ snapshot: z.string(), sequence: z.number(), selected_at: z.string(), current: z.boolean(), revision: z.string().nullable(), items: z.number(), warnings: z.number() }).nullable(),
  latestAttempt: z.object({ sequence: z.number(), status: z.string(), code: z.string().nullable(), finished_at: z.string().nullable(), errors: z.number(), truncated: z.boolean(), runner: z.string() }).nullable(),
  stale: z.boolean(),
});

const problem = z.object({ code: z.string(), package: z.string().nullable(), pluginId: z.string().nullable(), message: z.string() });

export const sourceListSchema = z.object({
  site: z.string(),
  sources: z.array(source),
  /** Sources taken out of the site for good (`sources.remove`); absent: none. Their page IDs stay taken. */
  retired: z.array(z.object({ id: z.string(), plugin: z.string(), at: z.string() })).optional(),
  identity: z.object({
    ledger: z.object({ observed: z.number(), bound: z.number(), published: z.number() }),
    acceptances: z.number(),
    backfilledAt: z.string().nullable(),
    verifiedHeads: z.array(z.object({ channel: z.string(), site_release: z.string(), generation: z.number() })),
  }),
  registryProblems: z.array(problem),
});

export const pluginListSchema = z.object({
  /** True when a registry file was read; where it lies stays out of the answer. */
  registryFile: z.boolean(),
  apiVersion: z.number(),
  plugins: z.array(z.object({
    id: z.string(),
    displayName: z.string(),
    status: z.literal('installed'),
    bundled: z.boolean(),
    origin: z.string(),
    package: z.string().nullable(),
    packageVersion: z.string(),
    apiVersion: z.number(),
    compatible: z.boolean(),
    normalizationVersion: z.string(),
    capabilities: z.object({ readMode: z.string(), media: z.boolean(), originKinds: z.array(z.string()), preservesLayout: z.boolean() }),
    credentials: z.array(z.string()),
  })),
  unavailable: z.array(z.object({ id: z.string(), displayName: z.string(), package: z.string().nullable(), origin: z.string().nullable(), status: z.string(), code: z.string(), reason: z.string(), fault: z.string() })),
  disabled: z.array(z.object({ id: z.string(), displayName: z.string(), package: z.string(), origin: z.string(), status: z.string(), summary: z.string(), reason: z.string() })),
  planned: z.array(z.object({ id: z.string(), displayName: z.string(), status: z.string(), summary: z.string(), reason: z.string() })),
  problems: z.array(problem),
});

export type SourceList = z.output<typeof sourceListSchema>;
export type PluginList = z.output<typeof pluginListSchema>;
