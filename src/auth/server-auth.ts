// A server's authentication and accounts, as its configuration names them:
// which adapter, where its files are, its secret. Files sit next to the project
// configuration, as the admin's drafts do.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

import { setting } from '@foliwake/release-formats/brand';

import { Accounts } from '../accounts/accounts.js';
import { AccountStore } from '../accounts/store.js';
import { ADAPTERS, type AdapterName } from './adapter.js';
import { type BuiltinAdapter, type BuiltinOptions, createBuiltinAdapter } from './builtin.js';
import { type MailSender, mailFromEnv } from './mail.js';
import { SecretFileError, authSecret } from './secret-file.js';

export interface ServerAuth {
  accounts: Accounts;
  adapter: BuiltinAdapter;
  /** Our database (0600 in the private directory): other server state of ours, such as CLI keys, sits beside the accounts. */
  accountsFile: string;
  /** The server's mail (none, or the provider its environment names). */
  mail: MailSender;
  publicOrigin: string;
  /** Waits for mail being sent (bounded), then closes the databases. */
  close(): Promise<void>;
}

export class ServerAuthError extends Error {}

/** `FOLIWAKE_AUTH_ADAPTER`: the only one today is `builtin`, which is also the default. */
export function adapterName(env: NodeJS.ProcessEnv = process.env): AdapterName {
  const named = setting('AUTH_ADAPTER', env) ?? 'builtin';
  if (!(ADAPTERS as readonly string[]).includes(named)) throw new ServerAuthError(`FOLIWAKE_AUTH_ADAPTER names "${named}"; this server knows ${ADAPTERS.join(', ')}.`);
  return named as AdapterName;
}

/**
 * The private directory of a server's sign-in state, beside its configuration: 0700, whatever
 * the umask. It holds session tokens and the signing secret.
 */
export function authDir(configFile: string): string {
  const dir = path.join(path.dirname(configFile), `.${path.basename(configFile)}.auth`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * A database file made 0600 before SQLite opens it; SQLite gives new -wal and -shm files the same
 * mode. Existing ones, from an older start or another umask, are repaired too.
 */
function privateDatabase(dir: string, name: string): string {
  const file = path.join(dir, name);
  closeSync(openSync(file, 'a', 0o600));
  for (const each of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) if (existsSync(each)) chmodSync(each, 0o600);
  return file;
}

export async function openServerAuth({ configFile, publicOrigin, mail: mailOption, log, limits, mailDrainMs, env = process.env }: { configFile: string; publicOrigin: string; mail?: MailSender; log?: (level: string, message: string) => void; limits?: BuiltinOptions['limits']; mailDrainMs?: number; env?: NodeJS.ProcessEnv }): Promise<ServerAuth> {
  adapterName(env);
  const mail = mailOption ?? mailFromEnv(env);
  const dir = authDir(configFile);
  const accountsFile = privateDatabase(dir, 'accounts.sqlite');
  const store = new AccountStore(accountsFile);
  const accounts = new Accounts(store);
  try {
    const adapter = await createBuiltinAdapter({
      publicOrigin,
      file: privateDatabase(dir, 'auth.sqlite'),
      secret: (() => {
        try {
          return authSecret(dir, env); // src/auth/secret-file.ts: made once, never half-written
        } catch (error) {
          throw error instanceof SecretFileError ? new ServerAuthError(error.message) : error;
        }
      })(),
      mail,
      mayReceiveLink: (email) => accounts.mayReceiveLink(email),
      ...(log ? { log } : {}),
      ...(limits ? { limits } : {}),
      ...(mailDrainMs === undefined ? {} : { mailDrainMs }),
    });
    return {
      accounts,
      adapter,
      accountsFile,
      mail,
      publicOrigin,
      close: async () => {
        await adapter.close();
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
