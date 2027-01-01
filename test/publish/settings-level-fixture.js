import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// This test process represents the next publisher. Only the supported maximum and the value
// written before hashing change. Neither a production switch nor a second decoder is needed.
export const fixture = { level: 1 };
const reader = import.meta.resolve('@foliwake/release-formats/site-settings');
const writer = import.meta.resolve('../../dist/publish/code.js');

export function nextPublisher() {
  return registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== reader && url !== writer) return result;
      const source = result.source.toString();
      if (url === reader) {
        const declaration = 'const SETTINGS_READER_LEVEL = 1';
        assert.ok(source.includes(declaration));
        return { ...result, source: source.replace(declaration, 'const SETTINGS_READER_LEVEL = 2') };
      }
      assert.match(source, /min_reader: 1/);
      const useFixture = `import { fixture } from '${import.meta.url}';\n`;
      return { ...result, source: useFixture + source.replace('min_reader: 1', 'min_reader: fixture.level') };
    },
  });
}
