// A question on the terminal before something that matters, for the commands that change live or remove for good.

/** Whether somebody sees the question and can answer it. */
export const isAttended = (): boolean => process.stdin.isTTY === true && process.stderr.isTTY === true;

/** «No» is the default. */
export async function ask(message: string): Promise<boolean> {
  const { confirm, isCancel } = await import('@clack/prompts');
  const answer = await confirm({ message, initialValue: false, input: process.stdin, output: process.stderr });
  return !isCancel(answer) && answer === true;
}
