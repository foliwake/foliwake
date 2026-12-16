// The configuration an installation offers when nobody names one: the server image sets FOLIWAKE_DEFAULT_CONFIG to
// its server's own file. The CLI turns it into FOLIWAKE_CONFIG at its start, so that everything that reads that
// variable (this engine and @foliwake/cli) finds the server's configuration in `docker exec … foliwake …`. Only when
// FOLIWAKE_CONFIG is absent: a file named there is the user's choice, and an empty value says "none".
import { envName, setting } from '@foliwake/release-formats/brand';

// The environments whose FOLIWAKE_CONFIG came from the default: after the change, the variable cannot tell.
const filledByDefault = new WeakSet<NodeJS.ProcessEnv>();

/** Fills an absent FOLIWAKE_CONFIG from FOLIWAKE_DEFAULT_CONFIG. */
export function applyDefaultConfig(env: NodeJS.ProcessEnv = process.env): void {
  const offered = setting('DEFAULT_CONFIG', env);
  if (!offered || setting('CONFIG', env) !== undefined) return;
  env[envName('CONFIG')] = offered;
  filledByDefault.add(env);
}

/** Whether FOLIWAKE_CONFIG of this environment is the installation's default, not the user's choice. */
export function isDefaultConfig(env: NodeJS.ProcessEnv): boolean {
  return filledByDefault.has(env);
}
