// What the commands `data backup-*` share: what somebody should know or look at goes to stderr for a person, and as the
// list `warnings` into the JSON answer, also into that of an error. With --json oclif prints nothing else.
import { DirectCommand } from './DirectCommand.js';

export abstract class BackupCommand extends DirectCommand {
  protected readonly warnings: string[] = [];

  protected readonly tell = (line: string): void => {
    this.warnings.push(line);
    this.logToStderr(line);
  };

  protected override toErrorJson(error: unknown): unknown {
    return { ...(super.toErrorJson(error) as object), warnings: this.warnings };
  }
}
