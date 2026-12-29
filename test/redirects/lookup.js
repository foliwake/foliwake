// Run with workerd test after the package build. No sockets, upstream calls or publication store.
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import { parseRedirectObject, REDIRECT_SCHEMA } from './redirect-object.js';
import { matchingRule, redirectPath } from './redirects.js';

const count = 20000;
const source = (i) => '/archive/' + String(i).padStart(155, '0');

function fixture() {
  const tables = [{ source: 'content', path: 'moves.csv', tab: null }];
  const rows = Array.from({ length: count }, (_, i) => [source(i), '/today', 301, false, 0, i + 2]);
  const bytes = new TextEncoder().encode(JSON.stringify({ rows, schema: REDIRECT_SCHEMA, tables }));
  const manifest = { format: REDIRECT_SCHEMA, digest: digestBytes(bytes), rows: count, bytes: bytes.length };
  return { bytes, manifest };
}

export default {
  async test() {
    const { bytes, manifest } = fixture();
    const rules = parseRedirectObject(bytes, manifest);
    if (rules?.size !== count) throw new Error('Incomplete redirect table');
    let hits = 0;
    for (let i = 0; i < count; i += 1) {
      const path = redirectPath(source(i) + '/');
      if (matchingRule(rules, path)?.destination === '/today') hits += 1;
    }
    if (hits !== count) throw new Error('Missing lookup');
    console.log(JSON.stringify({ bytes: bytes.length, hits }));
  },
};
