// `foliwake blocks render`: the block examples (components/<name>/<name>.example.md)
// rendered by the engine into HTML fragments, JSON manifests and Storybook (CSF)
// story modules (src/blocks/stories.ts). Reads only the code folder; no
// configuration, store, state or credentials.
import path from 'node:path';

import { Command, Flags } from '@oclif/core';

export default class BlocksRender extends Command {
  static summary = 'Render the block examples into HTML fragments and story files (for Storybook)';

  static description = `Every example of \`components/<name>/<name>.example.md\` goes through the page pipeline, as on \`/_dev/blocks\`. Written to --out: \`<block>/<example>.html\` (the engine's HTML), \`<block>/<example>.json\` (block, example, the stylesheets and scripts it needs), \`<block>.stories.js\` (a story module for @storybook/html-vite that mounts the fragments and calls each block's init(root, host, meta)), \`_foliwake/block-kit.js\` and \`_foliwake/lit-html.js\` (a copy of block-kit, the module \`@foliwake/block-kit\` that blocks import: alias \`@foliwake/block-kit\` to it, as the configuration of \`create --storybook\` does) and \`manifest.json\` (the index). Paths are relative to the code folder; image URLs are \`/components/…\`.
Foliwake owns the output folder: every run builds it afresh and swaps it in, so do not put your own files in it. A non-empty folder that this command did not write (no \`.foliwake-blocks-render\` marker), a malformed \`manifest.json\` or a linked folder is refused, and nothing is changed. Exit status 1 when an example has errors (it is left out).`;

  static examples = ['<%= config.bin %> blocks render', '<%= config.bin %> blocks render --watch', '<%= config.bin %> blocks render --out build/stories --code ../site'];

  static flags = {
    out: Flags.string({ description: 'output folder, relative to the code folder (default: .foliwake/stories)' }),
    code: Flags.string({ description: 'the code folder with components/ and styles/ (default: the current folder)' }),
    lang: Flags.string({ description: 'language of the block labels used as story titles (default: en)' }),
    watch: Flags.boolean({ description: 'render again after every change of components/, scripts/ or styles/ (Ctrl+C to stop)' }),
    help: Flags.help({ char: 'h' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(BlocksRender);
    const { DEFAULT_STORIES_DIR, renderStories } = await import('../../../blocks/stories.js');
    const { formatDiagnostic } = await import('../../../content/diagnostics.js');
    const codeRoot = path.resolve(flags.code ?? '.');
    const outDir = path.resolve(codeRoot, flags.out ?? DEFAULT_STORIES_DIR);
    const once = async (): Promise<number> => {
      let result;
      try {
        result = await renderStories({ codeRoot, outDir, ...(flags.lang ? { lang: flags.lang } : {}) });
      } catch (error) {
        this.logToStderr(`blocks render: ${(error as Error).message}`);
        return 2;
      }
      for (const problem of result.problems) this.logToStderr(`block definitions: ${problem}`);
      for (const diagnostic of result.diagnostics) this.logToStderr(formatDiagnostic(diagnostic));
      const cases = result.manifest.blocks.reduce((sum, block) => sum + block.cases.length, 0);
      const missing = result.manifest.blocks.filter((block) => block.example === null).map((block) => block.name);
      this.log(`${cases} example(s) of ${result.manifest.blocks.length} block(s) → ${path.relative(process.cwd(), outDir) || '.'}${missing.length ? ` (no example yet: ${missing.join(', ')})` : ''}`);
      return result.problems.length > 0 || result.diagnostics.some((d) => d.severity === 'error') ? 1 : 0;
    };
    const status = await once();
    if (!flags.watch) {
      process.exitCode = status;
      return;
    }
    if (status === 2) this.exit(2);
    const { createLiveCodeWatcher } = await import('../../../server/code-watcher.js');
    let running = Promise.resolve();
    const watcher = createLiveCodeWatcher({
      cwd: codeRoot,
      log: (line) => this.logToStderr(line),
      onChange: (files) => {
        if (files.every((file) => file.startsWith(`${path.relative(codeRoot, outDir).split(path.sep).join('/')}/`))) return;
        running = running.then(async () => void (await once()));
      },
      onError: (error) => this.logToStderr(`watching: ${(error as Error).message}`),
    });
    await watcher.start();
    this.log('Watching components/, scripts/, styles/, templates/ and editor/; Ctrl+C to stop.');
    await new Promise<void>((resolve) => {
      const stop = () => void watcher.stop().finally(resolve);
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  }
}
