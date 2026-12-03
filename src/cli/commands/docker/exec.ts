import { DockerCommand } from '../../DockerCommand.js';

export default class DockerExec extends DockerCommand {
  static description = 'Run the foliwake CLI inside an instance\'s server container (it reads the container\'s settings): `docker exec [name] -- <args>`';

  static examples = [
    '<%= config.bin %> docker exec -- account invite --email author@example.com',
    '<%= config.bin %> docker exec staging -- source plugins list',
  ];

  static strict = false;

  static usage = 'docker exec [NAME] -- <foliwake arguments>';

  async run(): Promise<void> {
    const { argv, flags } = await this.parse(DockerExec);
    const words = argv as string[];
    const raw = this.argv;
    const separator = raw.indexOf('--');
    const before = separator === -1 ? words : raw.slice(0, separator).filter((word) => !word.startsWith('-'));
    const rest = separator === -1 ? [] : raw.slice(separator + 1);
    const { DockerUsageError } = await import('../../../docker/context.js');
    if (separator === -1 || before.length > 1) throw new DockerUsageError('Usage: foliwake docker exec [NAME] -- <foliwake arguments>');
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, before[0]);
    const { runExec } = await import('../../../docker/lifecycle.js');
    process.exitCode = await runExec(ctx, instance, rest, process.stdin.isTTY === true && process.stdout.isTTY === true);
  }
}
