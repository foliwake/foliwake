// The classes of sign-in keys a device sign-in issues (docs: guide «Author extension»). A key's class follows
// from the client that asked for it, shown on the approval page and kept with the key:
//   cli        the CLI and anything else: 90 days after its last use (30 for an account with installation
//              authority), every procedure of the account's grant;
//   extension  the author browser extension (`foliwake-extension`): 30 days after its last use, and only the
//              procedures an author's extension calls, so a key taken from a browser cannot manage people,
//              sources, code or settings. Its account's grant still decides what it may do on each site.
export type KeyClass = 'cli' | 'extension';

export const EXTENSION_CLIENT = 'foliwake-extension';

const DAY_MS = 24 * 60 * 60 * 1000;

export const KEY_IDLE_MS: Readonly<Record<KeyClass, number>> = Object.freeze({
  cli: 90 * DAY_MS,
  extension: 30 * DAY_MS,
});

/**
 * A CLI key of an account with installation authority: it may run the whole server, so a forgotten or
 * stolen one lapses sooner than a member's.
 */
export const INSTALLATION_KEY_IDLE_MS = 30 * DAY_MS;

/** The class of a key issued to `client` (`foliwake-extension`, optionally `/<version>`). */
export function keyClassOf(client: string): KeyClass {
  return client === EXTENSION_CLIENT || client.startsWith(`${EXTENSION_CLIENT}/`) ? 'extension' : 'cli';
}

/** What an extension key may call: reading where a page is, viewing, previewing and publishing it. */
const EXTENSION_PROCEDURES: ReadonlySet<string> = new Set([
  'whoami',
  'account.me',
  'sites.list',
  'authors.locate',
  'authors.view',
  'authors.viewMedia',
  'authors.editorFile',
  'authors.previewPage',
  'channels.changes',
  'channels.publish',
  'channels.unpublish',
  'operations.get',
  'operations.wait',
]);

/** Whether a key of this class may call the procedure. */
export function classMayCall(keyClass: KeyClass, procedure: string): boolean {
  return keyClass === 'cli' || EXTENSION_PROCEDURES.has(procedure);
}
