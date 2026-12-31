// Parts of the start of the dashboard's server that close what was opened when it cannot start.
import type { Server } from 'node:http';

import { openPeople } from '../accounts/people.js';
import { noMail } from '../auth/mail.js';
import type { ServerAuth } from '../auth/server-auth.js';

/** Ends what a dashboard that cannot start has opened. */
export async function closeUnstarted(server: Server, auth: ServerAuth): Promise<void> {
  server.close();
  server.closeAllConnections();
  await auth.close();
}

/** Members, invitations and keys over the server's accounts. */
export async function openedPeople(auth: ServerAuth, publicOrigin: string, server: Server) {
  const { accounts, accountsFile, adapter } = auth;
  const mail = auth.mail === noMail ? null : auth.mail;
  try {
    return openPeople({ accounts, accountsFile, mail, signIn: `${publicOrigin}${adapter.signInUrl('/')}` });
  } catch (error) {
    await closeUnstarted(server, auth);
    throw error;
  }
}
