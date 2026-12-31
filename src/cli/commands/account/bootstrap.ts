import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class AccountBootstrap extends DirectCommand {
  static description = 'Create the first account of this server (admin of the default organisation) and print its sign-in link';

  static examples = ['<%= config.bin %> account bootstrap --email owner@example.com --public-origin https://foliwake.example'];

  static enableJsonFlag = true;

  static flags = {
    config: Flags.string({ description: 'project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder)' }),
    email: Flags.string({ description: 'e-mail address of the owner', required: true }),
    'public-origin': Flags.string({ description: 'where browsers reach this server (default: $FOLIWAKE_PUBLIC_ORIGIN)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(AccountBootstrap);
    const { serverAuthFromFlags } = await import('../../account-server.js');
    const { AccountsError } = await import('../../../accounts/accounts.js');
    const auth = await serverAuthFromFlags(this, flags);
    try {
      // On a self-hosted server the owner also runs the installation.
      const account = auth.accounts.bootstrap(flags.email, { installationAdmin: true });
      const link = await auth.adapter.issueSignInLink(account.email, '/');
      this.log(`Account ${account.id} (${account.email}) is admin of the default organisation.`);
      this.log(`One-time sign-in link (15 minutes): ${link}`);
      return { account: account.id, email: account.email, link };
    } catch (error) {
      if (error instanceof AccountsError) this.error(error.message, { exit: 1 });
      throw error;
    } finally {
      await auth.close();
    }
  }
}
