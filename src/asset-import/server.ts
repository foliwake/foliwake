// The server the migration tool talks to: core over HTTP with the caller of @foliwake/cli, and the files API. It uses
// only what a server of the media catalog has.
import type { PageAnswer } from '../core/pages/schemas.js';
import type { Change, CreatePlan, PlannedFile, ResolvedNames } from '../core/media/schemas.js';
import type { ImportRow } from './plan.js';

type OriginalFile = Pick<ImportRow, 'sha256' | 'bytes' | 'ext'>;
export type ItemNow = ResolvedNames['names'][number]['item'];

/** The pages of the preview and of live, with the releases they are from. */
export interface SitePages {
  preview: string | null;
  live: string | null;
  pages: PageAnswer[];
}

export interface ImportServer {
  origin: string;
  site: string;
  /** What each name means now, in the order asked. */
  resolve(names: readonly string[]): Promise<ItemNow[]>;
  planned(files: ReadonlyArray<{ path: string; file: OriginalFile }>): Promise<PlannedFile[]>;
  pages(): Promise<SitePages>;
  /** The names of the stored images a page lists on a channel, its page image included. */
  images(channel: 'preview' | 'live', path: string): Promise<string[]>;
  upload(file: OriginalFile, bytes: Buffer): Promise<void>;
  create(input: { request: string; path: string; file: OriginalFile }): Promise<Change>;
}

/** An answer about this one picture or item: the others may go on. Any other failure ends the run. */
export class RowRefused extends Error {}

interface Graph {
  nodes: Array<{ id: string; kind: string; key?: string }>;
  edges: Array<{ to: string; kind: string }>;
  coverage: { graph: { state: string } };
}

interface Caller {
  media: Record<'createPlan' | 'resolve' | 'create', (input: object) => Promise<unknown>>;
  pages: { list(input: object): Promise<SitePages & { cursor: string | null }> };
  sites: { storageGraph(input: object): Promise<Graph> };
}

const MANIFEST = {
  'media.createPlan': 'query',
  'media.resolve': 'query',
  'media.create': 'mutation',
  'pages.list': 'query',
  'sites.storageGraph': 'query',
};

const TRIES = 7;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Known {
  code: string;
  category: string;
  retryable: boolean;
  message: string;
}

const VERDICTS: readonly string[] = ['invalid', 'conflict', 'refused', 'not_found'];

/** Sends the same request until it is answered or refused for good; a lost answer is asked for again. */
async function repeated<T>(send: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await send();
    } catch (error) {
      const known = (error as { coreError?: Known }).coreError;
      if (known !== undefined && !known.retryable) {
        const { code, category, message } = known;
        const text = `${message} (${code})`;
        throw VERDICTS.includes(category) ? new RowRefused(text) : new Error(text, { cause: error });
      }
      if (error instanceof RowRefused || tried === TRIES) throw error;
      await pause(500 * 2 ** tried);
    }
  }
}

const ADDRESS_CHARS = 6_000;

/** What is asked, in parts that each fit the address of one question. */
function inParts<T>(asked: readonly T[], atOnce: number): T[][] {
  const parts: T[][] = [];
  let left = 0;
  for (const each of asked) {
    const length = encodeURIComponent(JSON.stringify(each)).length + 3;
    if (parts.length === 0 || parts.at(-1)!.length === atOnce || length > left) {
      parts.push([]);
      left = ADDRESS_CHARS;
    }
    parts.at(-1)!.push(each);
    left -= length;
  }
  return parts;
}

export async function httpServer({ origin, site, token }: { origin: string; site: string; token: string }) {
  const { createRemoteCaller } = await import('@foliwake/cli');
  const timed: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(60_000) });
  // The procedures may be newer than the contract the package was made with.
  const options = { origin, token, manifest: MANIFEST as never, fetch: timed };
  const core = createRemoteCaller(options) as unknown as Caller;

  async function put({ sha256, ext }: OriginalFile, bytes: Buffer): Promise<void> {
    const response = await fetch(`${origin}/api/sites/${encodeURIComponent(site)}/files/${sha256}.${ext}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: new Uint8Array(bytes),
      redirect: 'error',
      signal: AbortSignal.timeout(300_000),
    });
    const answer = (await response.json()) as { status?: string; error?: { code: string; message: string } };
    if (answer.status === 'present') return;
    const text = `${answer.error?.message ?? 'the file is not stored'} (${answer.error?.code ?? response.status})`;
    if (response.status === 429) await pause(15_000); // uploads are counted by the minute
    throw [413, 415, 422].includes(response.status) ? new RowRefused(text) : new Error(text);
  }

  const server: ImportServer = {
    origin,
    site,
    async resolve(names) {
      const items: ItemNow[] = [];
      for (const part of inParts(names, 200)) {
        const answer = (await repeated(() => core.media.resolve({ site, names: part }))) as ResolvedNames;
        items.push(...answer.names.map(({ item }) => item));
      }
      return items;
    },
    async planned(files) {
      const answers: PlannedFile[] = [];
      for (const part of inParts(files, 20)) {
        answers.push(...((await repeated(() => core.media.createPlan({ site, files: part }))) as CreatePlan).files);
      }
      return answers;
    },
    async pages() {
      const pages: PageAnswer[] = [];
      let input: object = { site, limit: 500 };
      for (;;) {
        const { preview, live, cursor, pages: some } = await repeated(() => core.pages.list(input));
        pages.push(...some);
        if (cursor === null) return { preview, live, pages };
        input = { site, limit: 500, preview, cursor };
      }
    },
    async images(channel, path) {
      const ask = { site, channel, pages: [{ path }] };
      const { nodes, edges, coverage } = await repeated(() => core.sites.storageGraph(ask));
      if (coverage.graph.state !== 'complete') throw new Error(`the server could not list the images of ${path}`);
      const listed = new Set(edges.filter(({ kind }) => kind === 'lists').map(({ to }) => to));
      const keys = nodes.flatMap(({ id, key }) => (listed.has(id) && key !== undefined ? [key] : []));
      return keys.map((key) => key.replace(/^preview\//, '')).sort();
    },
    upload: (file, bytes) => repeated(() => put(file, bytes)),
    // Every row is an item of its own: a twin of its bytes is meant.
    create: (input) => repeated(() => core.media.create({ site, ...input, allowDuplicate: true })) as Promise<Change>,
  };
  return server;
}
