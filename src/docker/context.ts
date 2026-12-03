// What every `foliwake docker` command works with: the docker runner, the environment (for the
// settings folder and, for `install`, the secrets of a run without a terminal), where to print,
// and whether questions may be asked. Commands build it from the process; tests from fakes.
import type { Readable, Writable } from 'node:stream';

import type { DockerRunner } from './runner.js';

export interface PromptStreams {
  input: Readable;
  output: Writable;
}

export interface Choice<T> {
  value: T;
  label: string;
  hint?: string;
}

/** The questions of the commands; @clack/prompts in a terminal (asker.ts), a script in tests. Cancelling throws DockerCancelled. */
export interface Asker {
  intro(title: string): void;
  text(message: string, options?: { initial?: string; validate?: (value: string) => string | undefined }): Promise<string>;
  /** Hidden input; empty allowed only with `optional`. */
  secret(message: string, options?: { optional?: boolean }): Promise<string>;
  select<T extends string>(message: string, choices: ReadonlyArray<Choice<T>>, initial: T): Promise<T>;
  confirm(message: string, initial: boolean): Promise<boolean>;
}

export interface DockerContext {
  docker: DockerRunner;
  env: NodeJS.ProcessEnv;
  out(line?: string): void;
  err(line?: string): void;
  /** Questions may be asked (a terminal, and not --no-interactive). */
  interactive: boolean;
  prompts: PromptStreams;
  /** The questions (default: @clack/prompts on `prompts`); asked only when `interactive`. */
  asker?: Asker;
  /** The version of this CLI (label dev.foliwake.cli). */
  cliVersion: string;
  /** True when `port` can be bound on `host` now (default: a test listen). */
  portFree?(host: string, port: number): Promise<boolean>;
  /** Opens a URL in the browser (default: open / xdg-open). */
  openBrowser?(url: string): void;
}

/** A command line or a situation the command refuses before changing anything: exit 2. */
export class DockerUsageError extends Error {}

/** Docker or Compose failed while the command ran: exit 1. */
export class DockerFailure extends Error {}

/** Ctrl+C or Escape in a question: nothing (more) was changed; exit 130. */
export class DockerCancelled extends Error {
  constructor() {
    super('Cancelled.');
  }
}
