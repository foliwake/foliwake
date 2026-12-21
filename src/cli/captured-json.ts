// One JSON document from a command that runs another: what the inner command prints with console.log (its --json
// result) is kept instead of printed, and handed back parsed, for the outer command to return as part of its own.

/** Runs `work` with what it prints with console.log kept, and answers that output parsed as one JSON document. */
export async function capturedJson(work: () => Promise<void>): Promise<unknown> {
  const printed: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => void printed.push(parts.map(String).join(' '));
  try {
    await work();
  } finally {
    console.log = log;
  }
  return JSON.parse(printed.join('\n')) as unknown;
}
