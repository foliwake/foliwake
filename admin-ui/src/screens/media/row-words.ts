// What a row of an upload says of its file: what would happen to it, how far it is, and what became of it.
import { refusalWords } from './file-form';
import { type UploadRow, type Verdict, nounOfRow } from './upload-rows';

export type Tone = 'busy' | 'ok' | 'copy' | 'problem' | 'plain';

export interface Said {
  tone: Tone;
  text: string;
  /** The file can be added as one that is only downloaded instead. */
  offersDownload?: boolean;
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;
const withShare = (text: string, share: number | null): string => (share === null ? text : `${text} ${percent(share)}`);

const copyText = (path: string | null, noun: string) =>
  path === null ? `This ${noun} is in the catalog already.` : `The same ${noun} as ${path}, which is used instead.`;

function refused(message: string, before = ''): Said {
  const { text, offersDownload } = refusalWords(message);
  return { tone: 'problem', text: `${before}${text}`, offersDownload };
}

function newText(row: UploadRow): string {
  return row.form?.ext === 'fwdl' ? 'New file, only to be downloaded' : `New ${nounOfRow(row)}`;
}

function verdictSaid(row: UploadRow, verdict: Verdict): Said {
  const noun = nounOfRow(row);
  switch (verdict.kind) {
    case 'reading':
      return { tone: 'busy', text: withShare('Reading the file…', row.share) };
    case 'checking':
      return { tone: 'busy', text: 'Looking for copies…' };
    case 'send':
      return { tone: 'plain', text: newText(row) };
    case 'here':
      return { tone: 'copy', text: `Already here${verdict.path ? `, as ${verdict.path}` : ''}. It is not sent.` };
    case 'copy':
      return { tone: 'copy', text: copyText(verdict.path, noun) };
    case 'twin':
      return { tone: 'copy', text: `The same ${noun} as ${verdict.fileName} in this upload. It is not sent.` };
    case 'refused':
      return refused(verdict.message);
    default:
      return { tone: 'problem', text: verdict.message };
  }
}

/** Whether the newest verdict says more of a refused row than its refusal. */
const isJudged = ({ kind }: Verdict): boolean => kind !== 'send' && kind !== 'checking';

const sendingText = ({ share }: UploadRow): string =>
  share === 1 ? 'The server is checking the file…' : withShare('Sending the file…', share);

export function saidOf(row: UploadRow, verdict: Verdict, path: string): Said {
  const { state, share } = row;
  switch (state.kind) {
    case 'storing':
      return { tone: 'busy', text: sendingText(row) };
    case 'sending':
      return { tone: 'busy', text: 'Saving. It can no longer be stopped.' };
    case 'saved':
      return { tone: 'ok', text: `Saved as ${path}` };
    case 'unknown':
      return { tone: 'problem', text: `Not known yet whether it was saved as ${path}: ${state.message}` };
    case 'refused':
      return isJudged(verdict) ? verdictSaid(row, verdict) : refused(state.message, 'Not saved: ');
    case 'stopped':
      if (!share || verdict.kind !== 'send') return verdictSaid(row, verdict);
      return { tone: 'plain', text: `Stopped at ${percent(share)}. Upload again to go on from there.` };
    default:
      return verdictSaid(row, verdict);
  }
}
