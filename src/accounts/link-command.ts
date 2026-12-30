// The command that prints a one-time sign-in link, to copy into a shell of the server: `account invite` and the members
// screen name it for an invited person when no mail was sent.

/** What a POSIX shell reads as it is. */
const PLAIN = /^[\w@%+=:,./-]+$/;

/** One argument for a POSIX shell. */
export const shellWord = (text: string): string => (PLAIN.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

export interface LinkCommand {
  email: string;
  /** Where browsers reach the server, when the command has to be told. */
  publicOrigin?: string | undefined;
  /** The configuration, when it is not the one the command finds itself. */
  config?: string | undefined;
}

export function linkCommand({ email, publicOrigin, config }: LinkCommand): string {
  const words = ['foliwake', 'account', 'link', '--email', email];
  if (publicOrigin !== undefined) words.push('--public-origin', publicOrigin);
  if (config !== undefined) words.push('--config', config);
  return words.map(shellWord).join(' ');
}
