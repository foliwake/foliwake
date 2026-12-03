// After every write of an instance's files, Compose itself says what it reads: `docker compose …
// config --format json`, kept in memory only (it holds the secrets; it is never printed or logged).
// Every key of the block must come out as the CLI wrote it in the server's environment (the .env is
// its env_file, so each of its variables is there). Anything else (an operator's line that
// overrides one, a quote left open that swallows the block) puts the previous files back byte for
// byte and refuses, naming the keys, never their values.
import { type DockerContext, DockerFailure, DockerUsageError } from './context.js';
import type { EnvFile } from './env-block.js';
import { ENV_KEYS, type EnvKey } from './env-keys.js';
import { type PreviousFiles, composeArgs, composeEnv, instanceDir, previousFiles, undoWrite, writeInstanceFiles } from './settings-files.js';

/** The keys whose effective value differs from what the CLI wrote (empty: all as written). */
export async function differingKeys(ctx: DockerContext, name: string, values: EnvFile['values']): Promise<EnvKey[]> {
  const result = await ctx.docker.run(composeArgs(ctx.env, name, ['config', '--format', 'json']), { env: composeEnv(ctx.env) });
  if (result.code !== 0) {
    // Compose's message can quote a line of the file: it is not repeated here.
    throw new DockerUsageError(
      `Compose cannot read the settings of ${name}. Nothing was changed. To see why: docker compose -p ` +
      `${name} --project-directory ${instanceDir(ctx.env, name)} config --quiet`,
    );
  }
  let environment: Record<string, unknown>;
  try {
    const config = JSON.parse(result.stdout) as { services?: { foliwake?: { environment?: Record<string, unknown> } } };
    environment = config.services?.foliwake?.environment ?? {};
  } catch {
    throw new DockerFailure(`docker compose config of ${name} did not answer in JSON.`);
  }
  const differing: EnvKey[] = [];
  for (const key of ENV_KEYS) {
    const raw = environment[key];
    // Compose prints a `$` of a value as `$$` (so its output can be read again).
    const effective = typeof raw === 'string' ? raw.replaceAll('$$', '$') : '';
    if (effective !== (values[key] ?? '')) differing.push(key);
  }
  return differing;
}

/**
 * Writes the files, checks them with Compose, and on any difference puts back what was there and
 * refuses. Returns the folder and how to undo this write (for a step that fails later, e.g. a pull).
 */
export async function writeVerified(
  ctx: DockerContext,
  name: string,
  files: { compose: string; env: EnvFile },
): Promise<{ dir: string; previous: PreviousFiles }> {
  const previous = await previousFiles(ctx.env, name);
  const dir = await writeInstanceFiles(ctx.env, name, files);
  let differing: EnvKey[];
  try {
    differing = await differingKeys(ctx, name, files.env.values);
  } catch (error) {
    await undoWrite(ctx.env, name, previous);
    throw error;
  }
  if (differing.length) {
    await undoWrite(ctx.env, name, previous);
    const them = differing.length > 1 ? 'them' : 'it';
    throw new DockerUsageError(
      `In ${dir}/.env, Compose does not read ${differing.join(', ')} as foliwake docker wrote ${them}: ` +
        `a line outside its block sets ${them} too, or a quote left open runs into the block. Nothing was changed. ` +
        'Compose takes the last definition in the file; remove the other definition (or close the quote) ' +
        'and run the command again.',
    );
  }
  return { dir, previous };
}
