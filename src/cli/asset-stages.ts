// What `asset add` and `asset push` say on stderr while a large file takes minutes: one line per stage.
import type { UploadStage } from '../files/upload/client-http.js';

const LINES: Record<UploadStage, string> = {
  hashing: 'Reading a large file to hash it.',
  'checking-here': 'Checking the whole file on this computer before it is sent. This can take minutes.',
  uploading: 'Uploading the file in parts. If this stops, the same command goes on where it was.',
  waiting: 'The file is stored. The server is busy with another large file; waiting for a free check.',
  checking: 'The file is stored. The server checks all of it now. This can take minutes.',
};

/** An `onStage` that prints each stage with `print`. */
export const printedStages = (print: (line: string) => void) => (stage: UploadStage) => print(LINES[stage]);
