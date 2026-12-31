import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

/** One answer for every address that gets no link, whatever the reason. */
const NO_LINK = 'There is no active account and no open invitation with this e-mail address on this server.';

export default class AccountLink extends DirectCommand {
  static description = 'Print a one-time sign-in link for an account or an invited address (a server without mail)';

  static examples = ['<%= config.bin %> account link --email author@example.com'];

  static enableJsonFlag = true;

  static flags = {
    config: Flags.string({ description: 'project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder)' }),
    email: Flags.string({
      description: 'e-mail address of the account, or one with an open invitation',
      required: true,
    }),
    'public-origin': Flags.string({ description: 'where browsers reach this server (default: $FOLIWAKE_PUBLIC_ORIGIN)' }),
    'return-to': Flags.string({ description: 'path to open after signing in', default: '/' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(AccountLink);
    const { serverAuthFromFlags } = await import('../../account-server.js');
    const { normaliseEmail } = await import('../../../accounts/store.js');
    const auth = await serverAuthFromFlags(this, flags);
    try {
      const email = normaliseEmail(flags.email);
      // The rule of a mailed link: an invited address has no account until it signs in the first time.
      if (!auth.accounts.mayReceiveLink(email)) this.error(NO_LINK, { exit: 1 });
      const link = await auth.adapter.issueSignInLink(email, flags['return-to']);
      this.log(`One-time sign-in link for ${email} (15 minutes): ${link}`);
      return { account: auth.accounts.store.accountByEmail(email)?.id ?? null, link };
    } finally {
      await auth.close();
    }
  }
}
