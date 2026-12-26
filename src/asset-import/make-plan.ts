// `--plan`: every art key the pages of a folder name, the picture it is on each page by the page's country, and the
// item that picture becomes. Reads only.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isPath, newRequestId, requestTime } from '../catalog/index.js';
import { ART_DEFAULT_VARIANT, artFileOf, artVariantsOf } from '../content/art-keys.js';
import { buildSite } from '../content/index.js';
import { readSiteCode } from '../content/site-code.js';
import type { PlannedFile } from '../core/media/schemas.js';
import { IMAGE_EXTENSIONS } from '@foliwake/release-formats/constants';
import type { Site } from '../sites/config.js';
import type { SourceConfig } from '../sources/config.js';
import { pageMapperOf } from '../sources/mappings.js';
import { EscapedArtKey } from './art-places.js';
import { type ArtEntry, type ArtTable, readManifests } from './manifests.js';
import { type ImportRow, PLAN_SCHEMA, type PageFile, type Plan, itemOfCreate, sha256Of } from './plan.js';
import { readPage, rewritten } from './rewrite-page.js';
import type { ImportServer } from './server.js';

export interface PlanInput {
  site: Site;
  source: SourceConfig;
  /** The source's pages folder in the working copy (absolute). */
  root: string;
  /** A copy of the shared library manifest (absolute); null: none. */
  library: string | null;
}

type Picture = Omit<ImportRow, 'item' | 'request'>;

/** Problems as they are found; the plan is made to its end all the same, so that a person sees them all. */
type Block = (problem: string) => void;

/** The front matter of every page, with what the source's mappings give it. No page is rendered. */
async function pagesOf({ source, root }: PlanInput, block: Block) {
  const mapper = pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [] }]);
  const { pages, diagnostics } = await buildSite({ cwd: root, contentRoot: root, mapper, renderPages: () => false });
  if (pages.length === 0) for (const { message } of diagnostics) block(message);
  for (const { source: file, path: at } of pages) {
    if (at === null) block(`${file}: the page cannot be read; see \`foliwake page check\``);
  }
  return pages;
}

/** The shared picture keeps its key; a country's own stands below the country. */
const targetOf = (key: string, variant: string) => (variant === ART_DEFAULT_VARIANT ? key : `${variant}/${key}`);

function isEntrysFile({ sha256, md5, size }: ArtEntry, bytes: Buffer): boolean {
  const md5Now = createHash('md5').update(bytes).digest('hex');
  return (
    (sha256 ?? sha256Of(bytes)) === sha256Of(bytes) &&
    (md5 ?? md5Now) === md5Now &&
    (size ?? bytes.length) === bytes.length
  );
}

async function readAny(root: string, variant: string, key: string) {
  for (const extension of IMAGE_EXTENSIONS) {
    const file = artFileOf(variant, key, extension);
    const bytes = await readFile(path.join(root, ...file.split('/'))).catch(() => null);
    if (bytes !== null) return { file, bytes, ext: extension.slice(1) };
  }
  return null;
}

/** The local picture of an entry; undefined when there is none to import, and the reason is told. */
async function pictureOf(
  root: string,
  table: ArtTable,
  key: string,
  variant: string,
  block: Block,
): Promise<Picture | undefined> {
  const entry = table.get(key)!.get(variant)!;
  const to = targetOf(key, variant);
  const name = `art:${key} (${variant})`;
  const found = await readAny(root, variant, key);
  if (found === null) return void block(`${name}: its picture is not in the folder; run \`foliwake art pull\``);
  const { file, bytes, ext } = found;
  if (entry.sha256 === null && entry.md5 === null) return void block(`${name}: its manifest entry has no checksum`);
  if (!isEntrysFile(entry, bytes)) return void block(`${file}: its bytes are not those of its manifest entry`);
  // The catalog calls such files .jpg, so the picture would get another address on every page.
  if (ext === 'jpeg') return void block(`${file}: name it .jpg, and publish that first`);
  if (!isPath(to)) return void block(`${name}: "${to}" is no path of the media catalog`);
  return { to, key, variant, file, sha256: sha256Of(bytes), bytes: bytes.length, ext };
}

interface Collected {
  pictures: Map<string, Picture>;
  pages: PageFile[];
}

/** The pages with keys, and one picture for each key and variant they mean. */
async function collect(input: PlanInput, table: ArtTable, authoring: string | null, block: Block): Promise<Collected> {
  const pictures = new Map<string, Picture>();
  const tried = new Map<string, Picture | undefined>();
  const pages: PageFile[] = [];

  async function pictureFor(file: string, key: string, country: unknown): Promise<string | undefined> {
    const variants = artVariantsOf(typeof country === 'string' ? country : null);
    const variant = variants.find((each) => table.get(key)?.has(each));
    if (variant === undefined) return void block(`${file}: art:${key} has no manifest entry`);
    const id = `${variant}/${key}`;
    if (!tried.has(id)) tried.set(id, await pictureOf(input.root, table, key, variant, block));
    const picture = tried.get(id);
    if (picture === undefined) return undefined;
    const other = pictures.get(picture.to);
    if (other !== undefined && other !== picture)
      block(`${other.file} and ${picture.file} would both be ${picture.to}`);
    pictures.set(picture.to, picture);
    return picture.to;
  }

  for (const { source, fields } of await pagesOf(input, block)) {
    try {
      const bytes = await readFile(path.join(input.root, source));
      const page = readPage(bytes, authoring);
      const names: Record<string, string> = {};
      for (const { key } of page.places) names[key] ??= (await pictureFor(source, key, fields?.country)) ?? '';
      if (page.places.length === 0 || Object.values(names).includes('')) continue;
      pages.push({ source, sha256: sha256Of(bytes), rewritten: sha256Of(rewritten(page, authoring, names)), names });
    } catch (error) {
      if (!(error instanceof EscapedArtKey)) throw error;
      block(`${source}, ${error.message}; write it as it is, and publish that first`);
    }
  }
  return { pictures, pages };
}

/** The row of a picture by what the server says a create would meet. */
function rowOf(site: string, made: Date, picture: Picture, planned: PlannedFile, block: Block): ImportRow[] {
  const { outcome, item, problem } = planned;
  if (outcome === 'refused') block(`${picture.file}: ${problem?.message}`);
  if (outcome === 'taken') block(`"${picture.to}" names another picture in the media catalog`);
  if (outcome === 'refused' || outcome === 'taken') return [];
  if (outcome === 'unchanged') return [{ ...picture, request: null, item: item!.id }];
  const request = newRequestId(requestTime(made));
  return [{ ...picture, request, item: itemOfCreate(site, request) }];
}

function sameBytes(pictures: readonly Picture[], planned: readonly PlannedFile[]): string[][] {
  const names = new Map<string, Set<string>>();
  pictures.forEach(({ sha256, to }, at) => {
    const twin = planned[at]!.outcome === 'duplicate' ? [planned[at]!.item?.path ?? '(an item you may not read)'] : [];
    names.set(sha256, new Set([...(names.get(sha256) ?? []), to, ...twin]));
  });
  return [...names.values()].filter(({ size }) => size > 1).map((same) => [...same].sort());
}

export async function makePlan(server: ImportServer, input: PlanInput, made = new Date()): Promise<Plan> {
  const { site, source, root, library } = input;
  const blocked = new Set<string>();
  const block: Block = (problem) => void blocked.add(problem);
  const { table, digests } = await readManifests(root, source.settings, library);
  const authoring = (await readSiteCode(site.codeRoot)).authoringDefault;
  const { pictures: byTarget, pages } = await collect(input, table, authoring, block);
  const pictures = [...byTarget.values()].sort((a, b) => (a.to < b.to ? -1 : 1));
  const files = pictures.map(({ to, sha256, bytes, ext }) => ({ path: to, file: { sha256, bytes, ext } }));
  const planned = await server.planned(files);
  const used = new Set(pictures.map(({ key, variant }) => `${key} (${variant})`));
  const entries = [...table].flatMap(([key, variants]) => [...variants.keys()].map((variant) => `${key} (${variant})`));
  const rows = pictures.flatMap((picture, at) => rowOf(server.site, made, picture, planned[at]!, block));
  return {
    schema: PLAN_SCHEMA,
    made: made.toISOString(),
    server: server.origin,
    site: server.site,
    source: source.id,
    folder: root,
    library,
    manifests: digests,
    authoring,
    rows,
    pages,
    blocked: [...blocked],
    unused: entries.filter((entry) => !used.has(entry)).sort(),
    sameBytes: sameBytes(pictures, planned),
  };
}
