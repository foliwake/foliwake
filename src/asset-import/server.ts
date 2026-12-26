// The server an import works with: the media catalog and the files API of one site. The work (make-plan.ts, apply.ts,
// verify.ts) knows this port only; `httpServer` is it over HTTP, with the caller of @foliwake/cli for core.
import type { Change, CreatePlan, PageUses, PlannedFile, ResolvedNames } from '../core/media/schemas.js';
import type { ImportRow } from './plan.js';

type OriginalFile = Pick<ImportRow, 'sha256' | 'bytes' | 'ext'>;

export type NamedNow = ResolvedNames['names'][number];
export type PageNow = PageUses['pages'][number];
export type Channel = 'preview' | 'live';

/** A source's pages in the release a channel shows. */
export interface SourcePages extends Pick<PageUses, 'release' | 'made'> {
  pages: PageNow[];
}

/** What publishing the preview would change on live, as the server compares them: page ids. */
export interface ChannelChanges {
  live: string | null;
  changed: string[];
  onlyLive: string[];
}

export interface ImportServer {
  origin: string;
  site: string;
  /** What each name means now, in the order asked. */
  resolve(names: readonly string[]): Promise<NamedNow[]>;
  /** What `create` would meet for each file, by the site's own rules and limits. */
  planned(files: ReadonlyArray<{ path: string; file: OriginalFile }>): Promise<PlannedFile[]>;
  /** The release a channel shows; null: none. */
  release(channel: Channel): Promise<string | null>;
  /** Every page of a source in that release. */
  pages(channel: Channel, source: string): Promise<SourcePages>;
  changes(preview: string): Promise<ChannelChanges>;
  /** Stores an original, checked by the server; the same file again changes nothing. */
  upload(file: OriginalFile, bytes: Buffer): Promise<void>;
  create(input: { request: string; path: string; file: OriginalFile }): Promise<Change>;
}

/**
 * A refusal of the server. `about`: `row`, this picture or its item only, and the others may go on; `run`, anything
 * else, a lost answer included: the import stops, and the same command goes on later.
 */
export class ServerRefusal extends Error {
  constructor(
    readonly about: 'row' | 'run',
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Caller {
  channels: {
    changes(input: object): Promise<{ live: string | null; pages: { id: string }[]; onlyLive: { id: string }[] }>;
  };
  media: {
    createPlan(input: object): Promise<CreatePlan>;
    resolve(input: object): Promise<ResolvedNames>;
    pageUses(input: object): Promise<PageUses>;
    create(input: object): Promise<Change>;
  };
}

/** The procedures may be newer than the contract the package was made with. */
const MANIFEST = {
  'channels.changes': 'query',
  'media.createPlan': 'query',
  'media.resolve': 'query',
  'media.pageUses': 'query',
  'media.create': 'mutation',
} as const;

const TRIES = 6;
const FIRST_PAUSE_MS = 500;
/** The server counts uploads by the minute. */
const RATE_PAUSE_MS = 15_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Failure {
  code: string;
  message: string;
  about: ServerRefusal['about'];
  /** The same request may be sent again after so long; null: it would be refused again. */
  againMs: number | null;
}

/** The categories of a core refusal that judge the request itself. */
const VERDICTS: readonly string[] = ['invalid', 'conflict', 'refused', 'not_found'];

/** A failure of core as @foliwake/cli gives it (`CoreFailure`); anything else is a connection that broke. */
function coreFailure(error: unknown, attempt: number): Failure {
  const known = (error as { coreError?: { code: string; category: string; retryable: boolean; message: string } })
    .coreError;
  const againMs = FIRST_PAUSE_MS * 2 ** attempt;
  if (known === undefined) return { code: 'SERVER_UNREACHABLE', message: String(error), about: 'run', againMs };
  const { code, category, retryable, message } = known;
  const isVerdict = VERDICTS.includes(category) && /^(MEDIA|CATALOG|CONTENT|FILE)_/.test(code);
  return { code, message, about: isVerdict ? 'row' : 'run', againMs: retryable ? againMs : null };
}

/** Sends the same request until it is answered, refused for good, or was tried often enough. */
async function repeated<T>(send: () => Promise<T>, failureOf: (error: unknown, attempt: number) => Failure) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      const { code, message, about, againMs } = failureOf(error, attempt);
      if (againMs === null || attempt + 1 >= TRIES) throw new ServerRefusal(about, code, message);
      await pause(againMs);
    }
  }
}

/** The statuses of the files API that are about the file sent. */
const FILE_STATUSES: readonly number[] = [400, 409, 413, 415, 422];

class UploadRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter: number | null,
    message: string,
  ) {
    super(message);
  }
}

function uploadFailure(error: unknown, attempt: number): Failure {
  const againMs = FIRST_PAUSE_MS * 2 ** attempt;
  if (!(error instanceof UploadRefused)) {
    return { code: 'SERVER_UNREACHABLE', message: String(error), about: 'run', againMs };
  }
  const { status, code, message, retryAfter } = error;
  const isBusy = status === 429 || status >= 500;
  const asked = retryAfter === null ? null : retryAfter * 1000;
  const wait = asked ?? (status === 429 ? RATE_PAUSE_MS : againMs);
  return { code, message, about: FILE_STATUSES.includes(status) ? 'row' : 'run', againMs: isBusy ? wait : null };
}

async function refusedUpload(response: Response): Promise<UploadRefused> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  const { code = 'HTTP_ERROR', message = `the server answered ${response.status}` } = body?.error ?? {};
  const seconds = Number(response.headers.get('retry-after') ?? Number.NaN);
  return new UploadRefused(response.status, code, Number.isFinite(seconds) ? seconds : null, message);
}

/** How long one upload may take, its check on the server included. */
const UPLOAD_MS = 5 * 60_000;
const ANSWER_MS = 60_000;

/** The most names or files of one question, and the most characters of them in its address. */
const NAMES_AT_ONCE = 100;
const FILES_AT_ONCE = 20;
const ADDRESS_CHARS = 6_000;

/** What is asked in parts that each fit the address of one question. */
export function inParts<T>(asked: readonly T[], atOnce: number): T[][] {
  const parts: T[][] = [];
  let left = 0;
  for (const each of asked) {
    const length = encodeURIComponent(JSON.stringify(each)).length + 3; // and its comma
    if (parts.length === 0 || parts.at(-1)!.length === atOnce || length > left) {
      parts.push([]);
      left = ADDRESS_CHARS;
    }
    parts.at(-1)!.push(each);
    left -= length;
  }
  return parts;
}

export interface ServerTarget {
  origin: string;
  site: string;
  token: string;
}

export async function httpServer({ origin, site, token }: ServerTarget): Promise<ImportServer> {
  const { createRemoteCaller } = await import('@foliwake/cli');
  const timed: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(ANSWER_MS) });
  const options = { origin, token, manifest: MANIFEST as never, fetch: timed };
  const { channels, media } = createRemoteCaller(options) as unknown as Caller;
  const ask = <T>(send: () => Promise<T>) => repeated(send, coreFailure);

  async function put({ sha256, ext }: OriginalFile, bytes: Buffer): Promise<void> {
    const url = `${origin}/api/sites/${encodeURIComponent(site)}/files/${sha256}.${ext}`;
    const response = await fetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: new Uint8Array(bytes),
      redirect: 'error',
      signal: AbortSignal.timeout(UPLOAD_MS),
    });
    if (!response.ok) throw await refusedUpload(response);
    const answer = (await response.json()) as { status?: unknown };
    if (answer.status !== 'present') throw new Error('the server did not say that the file is stored');
  }

  return {
    origin,
    site,
    async resolve(names) {
      const answers: NamedNow[] = [];
      for (const part of inParts(names, NAMES_AT_ONCE)) {
        answers.push(...(await ask(() => media.resolve({ site, names: part }))).names);
      }
      return answers;
    },
    async planned(files) {
      const answers: PlannedFile[] = [];
      for (const part of inParts(files, FILES_AT_ONCE)) {
        answers.push(...(await ask(() => media.createPlan({ site, files: part }))).files);
      }
      return answers;
    },
    release: async (channel) => (await ask(() => media.pageUses({ site, channel }))).release,
    async pages(channel, source) {
      const first = await ask(() => media.pageUses({ site, channel, source }));
      const { release, made, pages } = first;
      for (let { next } = first; next !== null; ) {
        const input = { site, channel, source, release, after: next };
        const more = await ask(() => media.pageUses(input));
        pages.push(...more.pages);
        next = more.next;
      }
      return { release, made, pages };
    },
    async changes(preview) {
      const { live, pages, onlyLive } = await ask(() => channels.changes({ site, preview }));
      return { live, changed: pages.map(({ id }) => id), onlyLive: onlyLive.map(({ id }) => id) };
    },
    upload: (file, bytes) => repeated(() => put(file, bytes), uploadFailure),
    // A twin of its bytes is meant: every row of a plan is an item of its own (docs/contracts/media-catalog.md §13.2).
    create: (input) => ask(() => media.create({ site, ...input, allowDuplicate: true })),
  };
}
