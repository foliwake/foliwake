// As what a file that is no picture is added, asked of the server before the file is read or a byte is sent: as a
// file of its format, which the server checks, or as one that is only downloaded. Which formats there are and how
// large a file may be is the server's one rule (`media.createPlan`); nothing here repeats it.
import { withoutWayOut } from '../../../../src/files/upload/way-out';
import type { CoreClient } from '../../api/core';
import type { StoredFile } from '../../api/media-types';
import { extensionOf, nameFromFile } from './path-name';

/** How the file is named to the server. */
export type FileForm = Pick<StoredFile, 'ext' | 'original'>;

export type JudgedFile = { form: FileForm } | { refused: string };

/** The most files one question names. */
export const JUDGED_AT_ONCE = 20;

/** The rule needs the size and the extension only; no file has this hash. */
const NOT_READ_YET = '0'.repeat(64);

const EXTENSION = /^[a-z0-9]{1,16}$/;

/** A file that is only downloaded, with the extension its author gave it. */
export function downloadForm(fileName: string): FileForm {
  const extension = extensionOf(fileName);
  return { ext: 'fwdl', original: EXTENSION.test(extension) ? extension : 'bin' };
}

/** A file as it was chosen; `asDownload`: to be added as one that is only downloaded, whatever its format. */
export interface ChosenFile {
  file: File;
  asDownload: boolean;
}

function firstForm({ file: { name: fileName }, asDownload }: ChosenFile): FileForm {
  if (asDownload) return downloadForm(fileName);
  const extension = extensionOf(fileName);
  return EXTENSION.test(extension) && extension !== 'fwdl' ? { ext: extension } : downloadForm(fileName);
}

/** A refusal of the file itself; any other is about its path, which is judged later. */
const isAboutFile = (code: string): boolean => /^(FILE|CONTENT)_/.test(code);

interface Asked {
  file: File;
  form: FileForm;
}

async function problemsOf(core: CoreClient, site: string, asked: readonly Asked[]) {
  if (asked.length === 0) return [];
  const files = asked.map(({ file, form }) => ({
    path: nameFromFile(file.name),
    file: { ...form, sha256: NOT_READ_YET, bytes: file.size },
  }));
  const { files: plans } = await core.mediaCreatePlan(site, files);
  return plans.map(({ problem }) => problem);
}

/** Judges at most JUDGED_AT_ONCE files, in their order. One of a format the server does not know is only downloaded. */
export async function judge(core: CoreClient, site: string, files: readonly ChosenFile[]): Promise<JudgedFile[]> {
  const first = files.map((chosen) => ({ file: chosen.file, form: firstForm(chosen) }));
  const problems = await problemsOf(core, site, first);
  const isUnknown = (i: number) => problems[i]?.code === 'MEDIA_KIND_UNSUPPORTED';
  const downloads = first.filter((_, i) => isUnknown(i)).map(({ file }) => ({ file, form: downloadForm(file.name) }));
  const downloadProblems = await problemsOf(core, site, downloads);
  return first.map((asked, i) => {
    const at = downloads.findIndex(({ file }) => file === asked.file);
    const problem = at === -1 ? problems[i] : downloadProblems[at];
    if (problem && isAboutFile(problem.code)) return { refused: problem.message };
    return { form: (downloads[at] ?? asked).form };
  });
}

/** What a refusal says to a person, and whether the file can be added as one that is only downloaded instead. */
export function refusalWords(message: string): { text: string; offersDownload: boolean } {
  const text = withoutWayOut(message);
  return { text: text ?? message, offersDownload: text !== null };
}
