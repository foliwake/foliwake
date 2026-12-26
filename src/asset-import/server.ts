// The server an import works with: the media catalog and the files API of one site. The work (make-plan.ts, apply.ts,
// verify.ts) knows this port only; `httpServer` is it over HTTP, with the caller of @foliwake/cli for core.
import type { Change, ItemList, PageUses, ResolvedNames } from '../core/media/schemas.js';
import type { ImportRow } from './plan.js';

type OriginalFile = Pick<ImportRow, 'sha256' | 'bytes' | 'ext'>;

export type NamedNow = ResolvedNames['names'][number];
export type CatalogRow = ItemList['items'][number];
export type PageNow = PageUses['pages'][number];
export type Channel = 'preview' | 'live';

export interface ImportServer {
  origin: string;
  site: string;
  /** What each name means now, in the order asked. */
  resolve(names: readonly string[]): Promise<NamedNow[]>;
  /** Every item of the catalog. */
  items(): Promise<CatalogRow[]>;
  /** The pages of the release a channel shows, in the order asked; no release: null, and no page. */
  pages(channel: Channel, paths: readonly string[]): Promise<{ release: string | null; pages: PageNow[] }>;
  /** Stores an original, checked by the server; the same file again changes nothing. */
  upload(file: OriginalFile, bytes: Buffer): Promise<void>;
  create(input: { request: string; path: string; file: OriginalFile; allowDuplicate: boolean }): Promise<Change>;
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

interface MediaCaller {
  media: {
    list(input: object): Promise<ItemList>;
    resolve(input: object): Promise<ResolvedNames>;
    pageUses(input: object): Promise<PageUses>;
    create(input: object): Promise<Change>;
  };
}

/** The procedures may be newer than the contract the package was made with. */
const MANIFEST = {
  'media.list': 'query',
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

/** The most names or paths of one question, and the most characters of them in its address. */
const NAMES_AT_ONCE = 100;
const ADDRESS_CHARS = 6_000;

/** The names in parts that each fit the address of one question. */
export function inParts(names: readonly string[]): string[][] {
  const parts: string[][] = [];
  let left = 0;
  for (const name of names) {
    const length = encodeURIComponent(JSON.stringify(name)).length + 3; // and its comma
    if (parts.length === 0 || parts.at(-1)!.length === NAMES_AT_ONCE || length > left) {
      parts.push([]);
      left = ADDRESS_CHARS;
    }
    parts.at(-1)!.push(name);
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
  const { media } = createRemoteCaller(options) as unknown as MediaCaller;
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
      for (const part of inParts(names)) {
        answers.push(...(await ask(() => media.resolve({ site, names: part }))).names);
      }
      return answers;
    },
    async items() {
      const items: CatalogRow[] = [];
      let cursor: string | null = null;
      do {
        const input = { site, limit: 200, ...(cursor === null ? {} : { cursor }) };
        const page: ItemList = await ask(() => media.list(input));
        items.push(...page.items);
        cursor = page.cursor;
      } while (cursor !== null);
      return items;
    },
    async pages(channel, paths) {
      const first = await ask(() => media.pageUses({ site, channel, paths: [] }));
      const { release } = first;
      const pages: PageNow[] = [];
      for (const part of inParts(paths)) {
        pages.push(...(await ask(() => media.pageUses({ site, channel, release, paths: part }))).pages);
      }
      return { release, pages };
    },
    upload: (file, bytes) => repeated(() => put(file, bytes), uploadFailure),
    create: (input) => ask(() => media.create({ site, ...input })),
  };
}
