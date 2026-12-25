// What one server process takes of the files routes, whichever of its listeners a request reaches: the API with a sign-in
// key, the dashboard with a session (docs/contracts/files-api.md). A server with both gives them one set.
import { BodyBudget } from '../files/upload/body-budget.js';
import { RateLimit } from '../shared/rate-limit.js';
import type { FilesBudget } from './files-handlers.js';

const MINUTE_MS = 60_000;

export interface FilesLimits extends Record<FilesBudget, RateLimit> {
  /** The bytes of originals' bodies held at once. */
  originalBodies: BodyBudget;
}

/**
 * The rate limits count per account: 120 batch checks and whole files a minute; 600 session requests (a part of 16 MiB
 * each is 9.6 GB a minute, far above any normal upload, while a client that sends rejected parts over and over is
 * stopped).
 */
export const newFilesLimits = (originalBodies = new BodyBudget()): FilesLimits => ({
  files: new RateLimit(120, MINUTE_MS),
  sessions: new RateLimit(600, MINUTE_MS),
  originalBodies,
});
