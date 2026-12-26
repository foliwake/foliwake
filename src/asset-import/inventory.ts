// What a content folder holds for an import: every use of an art key as the engine itself resolves it for its page
// (src/content/art-uses.ts), the pictures behind them, and what of it cannot be proven against the art manifests. It
// reads the folder only, so the same folder gives the same inventory, and its digest says whether a folder still is
// what a plan was made from.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isPath, unaskedAssets } from '../catalog/index.js';
import { ART_DEFAULT_VARIANT, ART_FOLDER, artKeyOf, artVariantsOf } from '../content/art-keys.js';
import { EscapedArtKey } from '../content/art-places.js';
import type { ArtUse, ArtUses } from '../content/art-uses.js';
import type { PageAssets } from '../content/page-assets.js';
import type { PageResult } from '../content/page.js';
import type { SiteResult } from '../content/site.js';
import { checkFile } from '../files/check-format.js';
import { formatOf, originalKindFor } from '../files/kinds.js';
import { workspacePages } from '../operations/workspace-pages.js';
import { type Digest, digestRecord } from '../shared/canonical.js';
import type { Site } from '../sites/config.js';
import { pageMapperOf } from '../sources/mappings.js';
import type { SourceConfig } from '../sources/config.js';
import { type ArtEntry, type ArtTable, type Manifests, readManifests, sha256Of } from './manifests.js';
import type { Problem, UseRow } from './plan.js';
import { namesBySource, rewrittenPage } from './rewrite-page.js';

export interface InventoryInput {
  site: Site;
  source: SourceConfig;
  /** The source's pages folder in the working copy (absolute). */
  root: string;
  /** A copy of the shared library manifest (absolute); null: none. */
  library: string | null;
}

/** A picture some page shows, and where it goes. */
export interface Picture {
  to: string;
  key: string;
  variant: string;
  file: string;
  sha256: string;
  bytes: number;
  ext: string;
}

export interface FolderPage {
  source: string;
  /** Null for a page that cannot be read, which is a problem of the inventory. */
  path: string | null;
  sha256: string;
  /** The SHA-256 of the page with its keys written as names; null without keys, or when that cannot be made. */
  rewritten: string | null;
}

export interface Inventory {
  /** The folder it was taken of (absolute). */
  root: string;
  pages: FolderPage[];
  /** The dialect of pages that name none, by the site code. */
  authoring: string | null;
  manifests: Pick<Manifests, 'manifest' | 'library'>;
  pictures: Picture[];
  uses: UseRow[];
  problems: Problem[];
  unused: string[];
  otherFiles: string[];
  digest: Digest;
}

/** The catalog path of a picture: the shared one keeps its key, a country's stands below the country. */
export const targetOf = (key: string, variant: string): string =>
  variant === ART_DEFAULT_VARIANT ? key : `${variant}/${key}`;

class Seen implements ArtUses {
  readonly named = new Map<string, readonly string[]>();
  readonly #shown = new Map<string, ArtUse>();

  names(source: string, references: readonly string[]): void {
    if (references.length > 0) this.named.set(source, references);
  }

  shows(use: ArtUse): void {
    this.#shown.set(JSON.stringify([use.source, use.occ]), use);
  }

  get shown(): ArtUse[] {
    return [...this.#shown.values()];
  }
}

export const UNASKED = { message: 'Pictures of the media catalog are not looked up here.', fix: 'Run `foliwake page check`.' };

const problem = (code: string, message: string): Problem => ({ code, message });

/** What the shown keys of a page leave of the named ones. */
function notShown(named: readonly string[], shown: readonly string[]): string[] {
  const left = [...shown];
  return named.filter((reference) => {
    const at = left.indexOf(reference.trim());
    if (at !== -1) left.splice(at, 1);
    return at === -1;
  });
}

/** What the build says of the folder itself, such as a part of it that cannot be read. */
function folderProblems({ pages, diagnostics }: SiteResult): Problem[] {
  const ofPages = new Set(pages.flatMap((page) => page.diagnostics));
  const ofFolder = diagnostics.filter((diagnostic) => !ofPages.has(diagnostic));
  return ofFolder.map(({ code, message }) => problem('FOLDER_UNREADABLE', `${message} (${code})`));
}

/** Pages whose uses cannot all be told. */
function pageProblems(pages: readonly PageResult[], seen: Seen): Problem[] {
  const problems: Problem[] = [];
  for (const { source, path: at, diagnostics } of pages) {
    if (at === null) {
      const why = diagnostics.find(({ severity }) => severity === 'error')?.message ?? 'it has no path';
      problems.push(
        problem('PAGE_UNREADABLE', `${source}: the page cannot be read, so its pictures are unknown: ${why}`),
      );
    }
  }
  for (const [source, named] of seen.named) {
    const shown = seen.shown.filter((use) => use.source === source).map(({ reference }) => reference);
    for (const reference of new Set(notShown(named, shown))) {
      const why = 'the page has it in a place the engine does not show; see `foliwake page check`';
      problems.push(problem('USE_NOT_SHOWN', `${source}: ${reference}: ${why}.`));
    }
  }
  return problems;
}

/** `_art/<variant>/…` → the variant. */
function variantOf(file: string): string {
  const segments = file.split('/');
  return segments[segments.indexOf(ART_FOLDER) + 1]!;
}

interface Resolved {
  use: ArtUse;
  key: string;
  variant: string;
  entry: ArtEntry;
}

/** A use with the manifest entry it means, which must be the one whose picture the engine shows here. */
function resolvedUse(use: ArtUse, table: ArtTable): Resolved | Problem {
  const { source, reference, country, file } = use;
  const key = artKeyOf(reference);
  if (key === null) return problem('KEY_INVALID', `${source}: ${reference} is not a valid art key.`);
  const entries = table.get(key);
  const variant = artVariantsOf(country).find((each) => entries?.has(each));
  const shown = file === null ? null : variantOf(file);
  if (variant === undefined || (shown !== null && !entries!.has(shown))) {
    const hint = 'If the shared library has it, name a copy of the library with --library';
    return problem('ENTRY_MISSING', `${source}: ${reference} has no entry in the art manifest. ${hint}.`);
  }
  if (shown !== variant) {
    const missing = `the picture of its entry "${variant}" is not in ${ART_FOLDER}/${variant}/`;
    return problem('FILE_MISSING', `${source}: ${reference}: ${missing}. Run \`foliwake art pull\`.`);
  }
  return { use, key, variant, entry: entries!.get(variant)! };
}

/** Why the bytes are not provably those of the entry; null: they are. */
function bytesProblem({ use, entry }: Resolved, bytes: Buffer): Problem | null {
  const { sha256, md5 } = entry;
  if (sha256 === null && md5 === null) {
    const why = 'its manifest entry has no checksum, so the local file cannot be proven to be it';
    return problem('ENTRY_UNPINNED', `${use.file}: ${why}. Add "sha256" to the entry.`);
  }
  const md5Now = createHash('md5').update(bytes).digest('hex');
  const isSame = (sha256 ?? sha256Of(bytes)) === sha256Of(bytes) && (md5 ?? md5Now) === md5Now;
  if (isSame && (entry.size ?? bytes.length) === bytes.length) return null;
  return problem('BYTES_DIFFER', `${use.file}: its bytes are not those the art manifest names.`);
}

/** The picture as the catalog takes it, or why it does not. */
async function pictureOf(root: string, resolved: Resolved): Promise<Picture | Problem> {
  const { key, variant } = resolved;
  const file = resolved.use.file!;
  const place = path.join(root, ...file.split('/'));
  const bytes = await readFile(place);
  const differs = bytesProblem(resolved, bytes);
  if (differs !== null) return differs;
  const to = targetOf(key, variant);
  if (!isPath(to)) return problem('TARGET_INVALID', `${file}: "${to}" is no valid path of the media catalog.`);
  const extension = path.extname(file).toLowerCase();
  if (extension === '.jpeg') {
    const why = 'the media catalog calls such files .jpg, so the address of the picture on its pages would change';
    return problem('PICTURE_NAMED_JPEG', `${file}: ${why}. Name it .jpg and publish that first.`);
  }
  const kind = originalKindFor(extension);
  const format = kind && formatOf(kind, extension);
  if (!format) return problem('PICTURE_REFUSED', `${file}: the media catalog does not take ${extension} files.`);
  const checked = await checkFile(place, { size: bytes.length, format, label: file });
  if (checked === null) return problem('PICTURE_REFUSED', `${file} changed while it was read.`);
  if (!checked.ok) return problem('PICTURE_REFUSED', checked.message);
  return { to, key, variant, file, sha256: sha256Of(bytes), bytes: bytes.length, ext: format.ext.slice(1) };
}

const isProblem = (found: object): found is Problem => 'code' in found;

/** Two sources of one catalog path: a key below a country's code, and that country's variant of another key. */
function targetProblems(pictures: readonly Picture[]): Problem[] {
  const first = new Map<string, Picture>();
  return pictures.flatMap((picture) => {
    const other = first.get(picture.to);
    if (other === undefined) {
      first.set(picture.to, picture);
      return [];
    }
    return [problem('TARGET_TWICE', `${other.file} and ${picture.file} would both become "${picture.to}".`)];
  });
}

function unusedEntries(table: ArtTable, resolved: readonly Resolved[]): string[] {
  const used = new Set(resolved.map(({ key, variant }) => `${key} (${variant})`));
  const all = [...table].flatMap(([key, variants]) => [...variants.keys()].map((variant) => `${key} (${variant})`));
  return all.filter((entry) => !used.has(entry)).sort();
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A page's digest once it is rewritten; null for one with a key that cannot be told to the character. */
function rewrittenDigest(bytes: Buffer, authoring: string | null, names: ReadonlyMap<string, string>): string | null {
  try {
    return sha256Of(rewrittenPage(bytes, authoring, names));
  } catch (error) {
    if (error instanceof EscapedArtKey) return null;
    throw error;
  }
}

async function folderPages(
  root: string,
  pages: readonly PageResult[],
  digestOf: (source: string, bytes: Buffer) => string | null,
): Promise<FolderPage[]> {
  const found: FolderPage[] = [];
  for (const { source, path: at } of pages) {
    const bytes = await readFile(path.join(root, source));
    found.push({ source, path: at, sha256: sha256Of(bytes), rewritten: digestOf(source, bytes) });
  }
  return found;
}

/** One picture of each file, or its problem. */
async function picturesOf(root: string, resolved: readonly Resolved[]): Promise<Array<Picture | Problem>> {
  const byFile = new Map(resolved.map((each) => [each.use.file!, each]));
  const found: Array<Picture | Problem> = [];
  for (const file of [...byFile.keys()].sort(byText)) found.push(await pictureOf(root, byFile.get(file)!));
  return found;
}

/** The pages of the folder as the engine makes them, and every art key it met. */
export async function folderBuild({ site, source, root }: Omit<InventoryInput, 'library'>, assets: PageAssets) {
  const mapper = pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [] }]);
  const seen = new Seen();
  const content = { root, sourceRoots: null, mapper };
  const { built, siteCode } = await workspacePages(site, content, { contentFolder: root, assets, artUses: seen });
  return { built, seen, authoring: siteCode.authoringDefault };
}

export async function takeInventory(input: InventoryInput): Promise<Inventory> {
  const { source, root, library } = input;
  const { table, ...manifests } = await readManifests(root, source.settings, library);
  const { built, seen, authoring } = await folderBuild(input, unaskedAssets(UNASKED));
  const { pages } = built;

  const answers = seen.shown.map((use) => resolvedUse(use, table));
  const resolved = answers.filter((answer): answer is Resolved => !isProblem(answer));
  const found = await picturesOf(root, resolved);
  const pictures = found.filter((each): each is Picture => !isProblem(each));
  const problems = [
    ...folderProblems(built),
    ...pageProblems(pages, seen),
    ...answers.filter(isProblem),
    ...found.filter(isProblem),
    ...targetProblems(pictures),
  ];
  const pathOf = new Map(pages.map((page) => [page.source, page.path]));
  const uses = resolved.map(({ use, key, variant }) => {
    const where = { page: pathOf.get(use.source) ?? '', source: use.source, occ: use.occ };
    return { ...where, key, variant, to: targetOf(key, variant) };
  });
  uses.sort((a, b) => byText(a.source, b.source) || byText(a.occ, b.occ));
  const names = namesBySource(uses);
  const texts = await folderPages(root, pages, (page, bytes) => {
    const own = names.get(page);
    return own === undefined || problems.length > 0 ? null : rewrittenDigest(bytes, authoring, own);
  });
  const manifestDigests = [manifests.manifest?.sha256 ?? null, manifests.library?.sha256 ?? null];
  return {
    root,
    pages: texts,
    authoring,
    manifests,
    pictures,
    uses,
    problems,
    unused: unusedEntries(table, resolved),
    otherFiles: [...new Set(pages.flatMap(({ data }) => Object.keys(data ?? {})))].sort(byText),
    digest: digestRecord({ pages: texts, manifests: manifestDigests, pictures, uses }) as Digest,
  };
}
