// Errors of choosing the project configuration (src/cli/config-file.ts). Their
// texts are fixed and safe to show to any client; core maps them by class.
import { BRAND } from '@foliwake/release-formats/brand';

/** A command could not settle which configuration to use. */
export class ConfigSelectionError extends Error {
  constructor(
    readonly code: 'CONFIG_REQUIRED' | 'EMPTY_NAME' | 'CONFIG_UNTRUSTED' | 'CONFIG_UNREADABLE',
    message: string,
  ) {
    super(message);
    this.name = 'ConfigSelectionError';
  }
}

/** No project configuration was named, and the folder has none. */
export class ConfigRequiredError extends ConfigSelectionError {
  constructor() {
    super('CONFIG_REQUIRED', `This command needs a project configuration: pass --config <file>, set ${BRAND.envPrefix}CONFIG, or run it in a folder with ${BRAND.command}.config.json. To create one, run \`${BRAND.command} admin --config ${BRAND.command}.config.json --create\` or follow docs/quickstart.md.`);
    this.name = 'ConfigRequiredError';
  }
}

/** `--config` was given with nothing in it. Not CONFIG_REQUIRED: that some commands take as "there is no project". */
export class ConfigEmptyError extends ConfigSelectionError {
  constructor() {
    super('EMPTY_NAME', '--config is empty: name the configuration file.');
    this.name = 'ConfigEmptyError';
  }
}

/** ./foliwake.config.json was found, but this computer has not trusted it (as it is now). */
export class ConfigUntrustedError extends ConfigSelectionError {
  constructor() {
    super('CONFIG_UNTRUSTED', `./${BRAND.command}.config.json in this folder is not trusted on this computer (new, or changed since it was trusted). It names credential variables or addresses beyond this computer, so it decides where credentials from your environment are sent: read it, then run \`${BRAND.command} config trust\`, or name it with --config. Nothing was read or sent.`);
    this.name = 'ConfigUntrustedError';
  }
}

/** Whether ./foliwake.config.json exists, or what it holds, could not be determined. */
export class ConfigUnreadableError extends ConfigSelectionError {
  constructor(detail: string) {
    super('CONFIG_UNREADABLE', `Cannot tell whether ./${BRAND.command}.config.json in this folder can be used (${detail}). Nothing was run, also not on a server: fix it, or name a configuration with --config.`);
    this.name = 'ConfigUnreadableError';
  }
}

/** The configuration an installation offers by default is there, but cannot be read. */
export class DefaultConfigUnreadableError extends ConfigSelectionError {
  constructor(file: string, detail: string) {
    const problem = `The server's configuration ${file} cannot be read (${detail}), so nothing was run.`;
    const other = `name another configuration with --config, or set ${BRAND.envPrefix}CONFIG to an empty value`;
    super('CONFIG_UNREADABLE', `${problem} Run the command as a user who may read it, ${other} to go on without one.`);
    this.name = 'DefaultConfigUnreadableError';
  }
}
