import { Command, Flags } from '@oclif/core';

export default class AccountLink extends Command {
  static description = 'Print a one-time sign-in link for an existing account (a server without mail)';

  static examples = ['<%= config.bin %> account link --email author@example.com'];

  static enableJsonFlag = true;

  static flags = {
    config: Flags.string({ description: 'project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder)' }),
    email: Flags.string({ description: 'e-mail address of the account', required: true }),
    'public-origin': Flags.string({ description: 'where browsers reach this server (default: $FOLIWAKE_PUBLIC_ORIGIN)' }),
    'return-to': Flags.string({ description: 'path to open after signing in', default: '/' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(AccountLink);
    const { serverAuthFromFlags } = await import('../../account-server.js');
    const auth = await serverAuthFromFlags(this, flags);
    try {
      const account = auth.accounts.store.accountByEmail(flags.email);
      if (!account || account.disabled) this.error('There is no active account with this e-mail address on this server.', { exit: 1 });
      const link = await auth.adapter.issueSignInLink(account.email, flags['return-to']);
      this.log(`One-time sign-in link for ${account.email} (15 minutes): ${link}`);
      return { account: account.id, link };
    } finally {
      await auth.close();
    }
  }
}
