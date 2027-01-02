// The files of one upload, and what becomes of each before and after it is sent. Exact copies are told before a byte
// goes: the browser hashes every file and asks the server what a new item would meet (docs/contracts/media-catalog.md
// §11). A copy is not sent unless the person keeps it as a picture of its own.
import type { PlannedFile, StoredFile } from '../../api/media-types';
import type { ChangeState } from './change-run';
import type { FileForm } from './file-form';
import { extensionOf, freeName, joinPath, nameFromFile, pathProblem, stemOf } from './path-name';

export interface UploadRow {
  key: number;
  file: File;
  /** The last part of the path it will get. */
  name: string;
  title: string;
  /** Known once the file was read. */
  stored: StoredFile | null;
  /** The person adds it unchecked, only to be downloaded, whatever its format. */
  asDownload: boolean;
  /** As what it is added; null for a picture, and for a file the server was not asked about yet. */
  form: FileForm | null;
  /** How much of it was read, and later is on the server, from 0 to 1; null when that is not known. */
  share: number | null;
  /** Where the server takes its parts. */
  session: string | null;
  /** It is being left out, and the server asked to give up its parts; or why the server did not. */
  leaving: 'asked' | { failed: string } | null;
  /** Why the file itself cannot be added here. */
  unusable: string | null;
  /** What the server said, and for which path. */
  plan: (PlannedFile & { path: string }) | null;
  /** Keep a copy of a picture that is there already as an item of its own. */
  isKept: boolean;
  /** Its change (change-run.ts); `ready` before the first send. */
  state: ChangeState;
  /** The path its change names, which a new folder or name no longer moves while the outcome is open. */
  sentPath: string | null;
}

/** States in which the change of a row stands, and nothing of the row may be typed anew. */
const FIXED: ReadonlySet<ChangeState['kind']> = new Set(['storing', 'sending', 'unknown', 'saved']);

export const isFixed = ({ state }: Pick<UploadRow, 'state'>): boolean => FIXED.has(state.kind);

export type Verdict =
  | { kind: 'reading' | 'checking' | 'send' }
  | { kind: 'refused' | 'name'; message: string }
  /** The picture is in the catalog: at this very path, or as another item (which may be hidden: null). */
  | { kind: 'here' | 'copy'; path: string | null }
  /** The same bytes as an earlier file of this upload. */
  | { kind: 'twin'; fileName: string };

export const EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'svg'] as const;
/** The largest original any site takes; a site's own limit may be lower, and the server says so. */
const BYTES_MAX = 64 * 1024 * 1024;
export const FILES_MAX = 100;

/** Why a file cannot be a picture, by its name and size alone. */
export function unusableFile({ name, size }: Pick<File, 'name' | 'size'>): string | null {
  const extension = extensionOf(name);
  if (!(EXTENSIONS as readonly string[]).includes(extension))
    return 'Only JPEG, PNG, WebP, AVIF, GIF and SVG pictures.';
  if (size === 0) return 'The file is empty.';
  return size > BYTES_MAX ? 'The file is over 64 MiB.' : null;
}

export const isPictureFile = ({ name }: Pick<File, 'name'>): boolean =>
  (EXTENSIONS as readonly string[]).includes(extensionOf(name));

/** Why a file cannot be added, as far as its name and size say; the server judges a file that is no picture. */
function unusableHere(file: File): string | null {
  if (isPictureFile(file)) return unusableFile(file);
  return file.size === 0 ? 'The file is empty.' : null;
}

/** Whether the row becomes a picture of the catalog; a picture that is only downloaded is a file like any other. */
export const isAddedAsPicture = ({ file, asDownload }: Pick<UploadRow, 'file' | 'asDownload'>): boolean =>
  isPictureFile(file) && !asDownload;

/** What a row is called: a picture, or any other file. */
export const nounOfRow = (row: Pick<UploadRow, 'file' | 'asDownload'>): 'picture' | 'file' =>
  isAddedAsPicture(row) ? 'picture' : 'file';

/** Whether the row becomes a video of the catalog. */
export const isAddedAsVideo = ({ form }: Pick<UploadRow, 'form'>): boolean => form?.ext === 'mp4';

/** The server has parts of the file, and waits for the others. */
export const isPartlySent = ({ session, state }: Pick<UploadRow, 'session' | 'state'>): boolean =>
  session !== null && state.kind !== 'saved';

const FRESH = {
  stored: null,
  asDownload: false,
  form: null,
  share: null,
  session: null,
  leaving: null,
  plan: null,
  isKept: false,
  sentPath: null,
  state: { kind: 'ready' },
} as const;

/** Rows for the files a person chose, each with a name no other row has. */
export function rowsFor(files: readonly File[], before: readonly UploadRow[], firstKey: number): UploadRow[] {
  const names = new Set(before.map(({ name }) => name));
  return files.map((file, index) => {
    const name = freeName(nameFromFile(file.name), (candidate) => !names.has(candidate));
    names.add(name);
    return { ...FRESH, key: firstKey + index, file, name, title: stemOf(file.name), unusable: unusableHere(file) };
  });
}

/** The extension a file is stored with: of the formats that have two, one. */
const storedExt = ({ ext }: StoredFile): string => (ext === 'jpeg' ? 'jpg' : ext);

/** What the catalog takes for a copy (src/core/media/lookup.ts): the same bytes in the same format. */
const isSame = (a: StoredFile | null, b: StoredFile | null) =>
  a !== null && b !== null && a.sha256 === b.sha256 && storedExt(a) === storedExt(b);

/** The path a row goes to: the one its change names while that stands, and the one it got once it is saved. */
export function pathOf(row: UploadRow, folder: string): string {
  if (row.state.kind === 'saved' && row.state.item) return row.state.item.path;
  return isFixed(row) && row.sentPath !== null ? row.sentPath : joinPath(folder, row.name);
}

function namedTwice(row: UploadRow, rows: readonly UploadRow[], folder: string): boolean {
  const path = pathOf(row, folder);
  return rows.some((other) => other !== row && other.unusable === null && pathOf(other, folder) === path);
}

function plannedVerdict({ outcome, item, problem }: PlannedFile, isKept: boolean, noun: string): Verdict {
  if (outcome === 'unchanged') return { kind: 'here', path: item?.path ?? null };
  if (outcome === 'duplicate' && !isKept) return { kind: 'copy', path: item?.path ?? null };
  if (outcome === 'refused' && problem?.code !== 'CATALOG_NAME_TAKEN') {
    return { kind: 'refused', message: problem?.message ?? 'The server refused this file.' };
  }
  if (outcome === 'trashed') {
    return { kind: 'name', message: `A ${noun} in the trash keeps this path. Restore it, or choose another name.` };
  }
  if (outcome === 'taken' || outcome === 'refused') return { kind: 'name', message: `Another ${noun} has this path.` };
  return { kind: 'send' };
}

/** What would happen to a row that is not sent yet. */
export function verdictOf(row: UploadRow, rows: readonly UploadRow[], folder: string): Verdict {
  if (row.unusable !== null) return { kind: 'refused', message: row.unusable };
  if (row.stored === null) return { kind: 'reading' };
  const twin = rows.find((other) => other.key < row.key && isSame(other.stored, row.stored));
  if (twin && !row.isKept) return { kind: 'twin', fileName: twin.file.name };
  const path = pathOf(row, folder);
  const problem = pathProblem(path);
  if (problem !== null) return { kind: 'name', message: problem };
  if (namedTwice(row, rows, folder)) return { kind: 'name', message: 'Another file of this upload has this name.' };
  if (row.plan === null || row.plan.path !== path) return { kind: 'checking' };
  return plannedVerdict(row.plan, row.isKept, nounOfRow(row));
}

/** Whether a row can be sent now: for the first time, again after a failure, or the same request once more. */
export function isSendable(row: UploadRow, rows: readonly UploadRow[], folder: string): boolean {
  // Also when the server could not be told: the person does not want it, until they say otherwise.
  if (row.leaving !== null) return false;
  if (row.state.kind === 'unknown') return true;
  return !isFixed(row) && verdictOf(row, rows, folder).kind === 'send';
}

/** The rows the server has to be asked about: read, well named, and not asked for this path yet. */
export function unplanned(rows: readonly UploadRow[], folder: string): UploadRow[] {
  return rows.filter((row) => !isFixed(row) && verdictOf(row, rows, folder).kind === 'checking');
}

export interface UploadCounts {
  toSend: number;
  copies: number;
  problems: number;
  saved: number;
  /** Being left out, or not left out yet because the server could not be told. */
  leaving: number;
  /** On their way now. */
  sending: number;
  waiting: number;
}

export function countsOf(rows: readonly UploadRow[], folder: string): UploadCounts {
  const counts: UploadCounts = { toSend: 0, copies: 0, problems: 0, saved: 0, leaving: 0, sending: 0, waiting: 0 };
  for (const row of rows) {
    if (row.state.kind === 'saved') counts.saved += 1;
    else if (row.state.kind === 'storing' || row.state.kind === 'sending') counts.sending += 1;
    else if (row.leaving !== null) counts.leaving += 1;
    else if (isSendable(row, rows, folder)) counts.toSend += 1;
    else {
      const { kind } = verdictOf(row, rows, folder);
      if (kind === 'here' || kind === 'copy' || kind === 'twin') counts.copies += 1;
      else if (kind === 'refused' || kind === 'name') counts.problems += 1;
      else counts.waiting += 1;
    }
  }
  return counts;
}
