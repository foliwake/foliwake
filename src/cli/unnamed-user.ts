// A process may run under a user id that the system has no entry for (`docker run --user 1001`). The command
// framework asks for that entry to learn the user's shell when SHELL is not set, and stops when there is none. No
// command needs the shell: it only picks the form of shell completions. So such a user gets the plain one.
import os from 'node:os';

const PLAIN_SHELL = '/bin/sh';

function isKnownUser(): boolean {
  try {
    os.userInfo();
    return true;
  } catch {
    return false;
  }
}

/** Sets SHELL for a user the system does not know; a SHELL that is set already stays. */
export function nameShellOfUnknownUser(env: NodeJS.ProcessEnv = process.env): void {
  if (env.SHELL === undefined && !isKnownUser()) env.SHELL = PLAIN_SHELL;
}
