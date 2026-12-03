// `foliwake blocks schema`: the JSON Schema of block definitions (src/blocks/schema.ts).
import path from 'node:path';

import { Command, Flags } from '@oclif/core';

export default class BlocksSchema extends Command {
  static summary = 'Write the JSON Schema of block definitions for editors, or print it';

  static description = `Writes the schema of \`components/<name>/<name>.json\` to \`.foliwake/schemas/block-1.schema.json\` in the code folder, the file the \`$schema\` of each definition names (git-ignored; run again after updating the engine). With --print it goes to standard output instead. \`foliwake dev\` serves it at /_foliwake/block-1.schema.json.`;

  static examples = ['<%= config.bin %> blocks schema', '<%= config.bin %> blocks schema --print > block.schema.json'];

  static flags = {
    print: Flags.boolean({ description: 'print the schema instead of writing it' }),
    code: Flags.string({ description: 'the code folder (default: the current folder)' }),
    help: Flags.help({ char: 'h' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(BlocksSchema);
    const { engineFileBytes, writeLocalSchema } = await import('../../../blocks/site-kit.js');
    const { BLOCK_SCHEMA_FILE } = await import('../../../blocks/schema.js');
    if (flags.print) {
      process.stdout.write(engineFileBytes(BLOCK_SCHEMA_FILE));
      return;
    }
    this.log(`wrote ${await writeLocalSchema(path.resolve(flags.code ?? '.'))}`);
  }
}
