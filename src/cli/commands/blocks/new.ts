// `foliwake blocks new <name>`: scaffolds a block folder (src/blocks/scaffold.ts).
// Reads and writes only the code folder; no configuration, store or credentials.
import path from 'node:path';

import { Args, Command, Flags } from '@oclif/core';

export default class BlocksNew extends Command {
  static summary = 'Create a block: components/<name>/ with its definition, stylesheet and optionally JavaScript and examples';

  static description = `Writes \`components/<name>/<name>.json\` (a title and text, with labels and \`$schema\`), \`<name>.css\` (in \`@layer blocks\`, scoped to \`[data-component="<name>"]\`, using the site's CSS variables) and, with --js or --react, \`<name>.js\` using block-kit (\`import { defineBlock, html } from '@foliwake/block-kit'\`, served by the engine; --js also adds its labels \`ui\` and its \`events\` to the definition, --react adds \`scripts/react-view.js\` when the project has none). --example adds \`<name>.example.md\` with two examples. Existing files are never replaced. The new files are checked with the same rules as \`page check\` and \`code prepare\` before they are written. Also writes the JSON Schema for editors to \`.foliwake/schemas/\` and the blocks' types to \`.foliwake/types/\`.`;

  static examples = ['<%= config.bin %> blocks new callout', '<%= config.bin %> blocks new quiz --js --example', '<%= config.bin %> blocks new rating --react --code ../site'];

  static args = { name: Args.string({ description: 'block name: lowercase letters, digits and "-", starting with a letter', required: true }) };

  static flags = {
    js: Flags.boolean({ description: 'add <name>.js using block-kit', exclusive: ['react'] }),
    react: Flags.boolean({ description: 'add <name>.js that renders with React (block-kit ctx.mount and scripts/react-view.js): the shell\'s host.react, else the vendored scripts/vendor/react.js when the project has it (`create --react`)', exclusive: ['js'] }),
    example: Flags.boolean({ description: 'add <name>.example.md (block examples)' }),
    code: Flags.string({ description: 'the code folder with components/ (default: the current folder)' }),
    help: Flags.help({ char: 'h' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(BlocksNew);
    const { ScaffoldError, scaffoldBlock } = await import('../../../blocks/scaffold.js');
    const codeRoot = path.resolve(flags.code ?? '.');
    let result;
    try {
      result = await scaffoldBlock({ codeRoot, name: args.name, kind: flags.react ? 'react' : flags.js ? 'js' : 'html', withExample: flags.example });
    } catch (error) {
      if (error instanceof ScaffoldError) this.error(error.message, { exit: 1 });
      throw error;
    }
    for (const file of result.files) this.log(`created ${file}`);
    this.log(`schema for editors: ${result.schema}`);
    this.log(`types for editors: ${result.types.join(', ')}`);
    for (const problem of result.otherProblems) this.logToStderr(`other site code: ${problem}`);
    this.log(`Use it in a page as :::${args.name} … ::: (front matter or site.yaml \`authoring: blocks-v3\`).`);
  }
}
