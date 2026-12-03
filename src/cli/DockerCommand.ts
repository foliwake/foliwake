// Base class of `foliwake docker …` (src/docker/): builds the context from this process (the real
// docker CLI, stdin/stdout, the environment), checks the engine and Compose first, and maps the
// errors to exit codes: a refusal 2, a Docker failure 1, a cancelled question 130.
import { Command, Errors, Flags } from '@oclif/core';

import type { DockerContext } from '../docker/context.js';
import type { Instance } from '../docker/instance.js';

export abstract class DockerCommand extends Command {
  static baseFlags = {
    interactive: Flags.boolean({
      allowNo: true,
      description: 'ask for missing values (default: only when stdin and stdout are a terminal)',
      helpGroup: 'GLOBAL',
    }),
  };

  /** The context of this run; the engine is checked (exit 2 when it does not answer or Compose is too old). */
  protected async dockerContext(interactive: boolean | undefined): Promise<DockerContext> {
    const { execDocker } = await import('../docker/runner.js');
    const { engineVersion } = await import('../create/files.js');
    const { checkEngine } = await import('../docker/engine.js');
    const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
    const ctx: DockerContext = {
      docker: execDocker,
      env: process.env,
      out: (line = '') => void process.stdout.write(`${line}\n`),
      err: (line = '') => void process.stderr.write(`${line}\n`),
      interactive: interactive ?? terminal,
      prompts: { input: process.stdin, output: process.stdout },
      cliVersion: await engineVersion(),
    };
    await checkEngine(ctx);
    return ctx;
  }

  /** The named instance, the only one, or the one chosen in a terminal. */
  protected async instance(ctx: DockerContext, name: string | undefined, options: { allowDataOnly?: boolean } = {}): Promise<Instance> {
    const { chooseInstance } = await import('../docker/instance.js');
    return chooseInstance(ctx, name, options);
  }

  protected async catch(error: Error & { exitCode?: number }): Promise<unknown> {
    if (error instanceof Errors.CLIError || error instanceof Errors.ExitError) return super.catch(error);
    const { DockerCancelled, DockerFailure, DockerUsageError } = await import('../docker/context.js');
    const { DockerMissing } = await import('../docker/runner.js');
    if (error instanceof DockerUsageError) {
      this.logToStderr(error.message);
      return this.exit(2);
    }
    if (error instanceof DockerCancelled) {
      this.logToStderr('Cancelled; nothing more was changed.');
      return this.exit(130);
    }
    if (error instanceof DockerFailure || error instanceof DockerMissing) {
      this.logToStderr(error.message);
      return this.exit(1);
    }
    throw error;
  }
}
