// The folder of this computer's Foliwake settings (sign-ins, trusted configurations).
import os from 'node:os';
import path from 'node:path';

import { setting } from '@foliwake/release-formats/brand';

/** `$FOLIWAKE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/foliwake`, else `~/.config/foliwake`. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const own = setting('CONFIG_DIR', env);
  if (own) return path.resolve(own);
  const xdg = env.XDG_CONFIG_HOME;
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config'), 'foliwake');
}
