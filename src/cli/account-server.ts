// What the `account` commands share: the server's authentication, opened from
// the same configuration and origin the server runs with.
import path from 'node:path';

import type { Command } from '@oclif/core';
import { setting } from '@foliwake/release-formats/brand';

import { MailSettingsError } from '../auth/mail.js';
import { chooseConfig } from './config-file.js';
import { type ServerAuth, ServerAuthError, openServerAuth } from '../auth/server-auth.js';

export async function serverAuthFromFlags(command: Command, flags: { config?: string | undefined; 'public-origin'?: string | undefined }): Promise<ServerAuth> {
  const file = chooseConfig(flags.config)?.file;
  if (!file) command.error('This command needs the server configuration: pass --config <file>, set FOLIWAKE_CONFIG, or run it in the folder of foliwake.config.json.', { exit: 2 });
  const origin = flags['public-origin'] ?? setting('PUBLIC_ORIGIN');
  if (!origin) command.error('Name where browsers reach this server: --public-origin <url> or FOLIWAKE_PUBLIC_ORIGIN.', { exit: 2 });
  let publicOrigin: string;
  try {
    publicOrigin = new URL(origin).origin;
  } catch {
    command.error(`"${origin}" is not an origin such as https://foliwake.example.`, { exit: 2 });
  }
  try {
    return await openServerAuth({ configFile: path.resolve(process.cwd(), file), publicOrigin });
  } catch (error) {
    if (error instanceof ServerAuthError || error instanceof MailSettingsError || error instanceof TypeError) command.error(error.message, { exit: 1 });
    throw error;
  }
}
