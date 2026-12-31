import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class AccountInvite extends DirectCommand {
  static description = 'Invite an e-mail address into an organisation with a role (accepted when it signs in, within 7 days)';

  static examples = [
    '<%= config.bin %> account invite --email author@example.com --role author',
    '<%= config.bin %> account invite --email dev@example.com --role developer --live --org acme --site acme-docs',
  ];

  static enableJsonFlag = true;

  static flags = {
    config: Flags.string({ description: 'project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder)' }),
    email: Flags.string({ description: 'e-mail address to invite', required: true }),
    role: Flags.string({ description: 'role in the organisation', options: ['admin', 'developer', 'author'], required: true }),
    org: Flags.string({ description: 'organisation', default: 'default' }),
    live: Flags.boolean({ description: 'a developer may also release to live' }),
    site: Flags.string({ description: 'only this site of the organisation (repeat for several; default: all of them)', multiple: true }),
    'public-origin': Flags.string({ description: 'where browsers reach this server (default: $FOLIWAKE_PUBLIC_ORIGIN)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(AccountInvite);
    const { serverAuthFromFlags } = await import('../../account-server.js');
    const { AccountsError } = await import('../../../accounts/accounts.js');
    const { linkCommand } = await import('../../../accounts/link-command.js');
    const { noMail } = await import('../../../auth/mail.js');
    const auth = await serverAuthFromFlags(this, flags);
    try {
      const invitation = auth.accounts.invite({ org: flags.org, email: flags.email, role: flags.role as 'admin' | 'developer' | 'author', live: flags.live, sites: flags.site ?? null, invitedBy: null });
      const signIn = `${auth.publicOrigin}${auth.adapter.signInUrl('/device')}`;
      let mailed = auth.mail !== noMail;
      if (mailed) try {
        await auth.mail.send({ to: invitation.email, subject: 'You are invited to Foliwake', text: `You are invited to the organisation "${invitation.org}" on Foliwake as ${invitation.role}.\n\nSign in with this address within 7 days: ${signIn}` });
      } catch {
        mailed = false;
      }
      this.log(`Invited ${invitation.email} to ${invitation.org} as ${invitation.role} until ${new Date(invitation.expiresAt).toISOString()}.`);
      this.log(`They accept by signing in with that address at ${signIn}.`);
      if (!mailed) {
        const { config, 'public-origin': publicOrigin } = flags;
        const command = linkCommand({ email: invitation.email, publicOrigin, config });
        this.log(`No invitation mail was sent. Print a one-time sign-in link and pass it on: ${command}`);
      }
      return { invitation: invitation.id, email: invitation.email, org: invitation.org, role: invitation.role, signIn, mailed };
    } catch (error) {
      if (error instanceof AccountsError || error instanceof TypeError) this.error(error.message, { exit: 1 });
      throw error;
    } finally {
      await auth.close();
    }
  }
}
