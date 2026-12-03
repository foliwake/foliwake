// The contracts of `credentials.list`, `credentials.set` and `credentials.remove`.
//
// A value goes in (`set`) and never comes out: no answer holds it, its length or its digest.
// What the fields can hold: names checked by the credential name rule; states, sources and
// timestamps written by the engine; the principal that stored a value; site, source and field IDs
// checked when the configuration loads; the e-mail address and project of a Google
// service-account key, which are not secret (the folder is shared with that address).
import { z } from 'zod';

/** An upper-case variable name; the configuration names credentials only this way. */
export const CREDENTIAL_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** The largest value `set` accepts (a service-account JSON key is about 2.4 KiB). */
export const MAX_CREDENTIAL_BYTES = 64 * 1024;

const name = z.string().regex(CREDENTIAL_NAME);

const serviceAccount = z.object({ clientEmail: z.string(), projectId: z.string().nullable() });

const use = z.object({ site: z.string(), source: z.string(), field: z.string() });

export const credentialListInput = z.strictObject({
  /** Only the names this site's sources use; absent: every site this grant administers. */
  site: z.string().min(1).optional(),
});

export const credentialListSchema = z.object({
  /** Whether this server can store values (`credentials.set`). */
  writable: z.boolean(),
  credentials: z.array(
    z.object({
      name: z.string(),
      set: z.boolean(),
      source: z.enum(['env', 'file']).nullable(),
      updatedAt: z.string().nullable(),
      by: z.string().nullable(),
      usedBy: z.array(use),
      serviceAccount: serviceAccount.nullable(),
    }),
  ),
});

export const credentialSetInput = z.strictObject({
  name,
  value: z.string().min(1).max(MAX_CREDENTIAL_BYTES),
});

export const credentialSetSchema = z.object({
  name: z.string(),
  updatedAt: z.string(),
  /** The environment has a value of this name too, and it wins until it is removed there. */
  shadowedByEnv: z.boolean(),
  serviceAccount: serviceAccount.nullable(),
});

export const credentialRemoveInput = z.strictObject({ name });

export const credentialRemoveSchema = z.object({
  name: z.string(),
  /** False: nothing was stored under this name. */
  removed: z.boolean(),
  /** The environment still sets this name. */
  stillSetByEnv: z.boolean(),
});

export type CredentialList = z.output<typeof credentialListSchema>;
export type CredentialSetResult = z.output<typeof credentialSetSchema>;
export type CredentialRemoveResult = z.output<typeof credentialRemoveSchema>;
