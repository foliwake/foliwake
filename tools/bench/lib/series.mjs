// Append-only JSON-lines files (the timing series, the phase reports, the progress log): every line is
// written and flushed to disk as soon as it is known, never held until the end. A checkpoint records the
// series' byte length; a restore truncates the series back to it, so replayed operations are counted once.
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { readFile, stat, truncate } from 'node:fs/promises';

/** Appends one JSON line to `file` and flushes it. */
export function appendLine(file, record) {
  const fd = openSync(file, 'a');
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Appends one text line (the progress log) and flushes it. */
export function appendText(file, line) {
  const fd = openSync(file, 'a');
  try {
    writeSync(fd, `${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The file's length in bytes (0 when it does not exist). */
export async function lengthOf(file) {
  return stat(file).then(
    (info) => info.size,
    () => 0,
  );
}

/** Cuts `file` back to `length` bytes (a checkpoint's offset). */
export async function truncateTo(file, length) {
  if ((await lengthOf(file)) > length) await truncate(file, length);
}

/** Every record of a JSON-lines file; a torn last line (an unclean stop mid-write) is ignored. */
export async function readLines(file) {
  const text = await readFile(file, 'utf8').catch(() => '');
  const records = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // a torn line: the restore truncates it away
    }
  }
  return records;
}
