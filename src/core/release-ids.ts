// The forms of the release IDs operations take, checked before anything is opened.
import { z } from 'zod';

export const siteId = z.string().min(1);
export const codeReleaseId = z.string().regex(/^cd_[0-9a-f]{64}$/);
export const siteReleaseId = z.string().regex(/^sr_[0-9a-f]{32}$/);
/** A full commit SHA, optionally `git:`-prefixed, as the engine records it. */
export const sourceRevision = z.string().regex(/^(?:git:)?[0-9a-f]{40}$/);
/** Deployment ordering, e.g. a CI run id. */
export const sequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
