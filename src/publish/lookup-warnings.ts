// What `code prepare` says of a lookup: this version publishes it and does not answer it yet.
import { collectionSiteOf } from '../collections/site-code.js';
import { lookupsOf } from '../collections/lookup-addresses.js';
import type { Diagnostic } from '../content/diagnostics.js';
import { collectionFilesOf } from './code-config-checks.js';

export function lookupWarnings(files: ReadonlyMap<string, Buffer>): Diagnostic[] {
  return lookupsOf(collectionSiteOf(collectionFilesOf(files))).map(({ name, output }) => ({
    code: 'LOOKUP_NOT_PUBLISHED',
    severity: 'warning',
    file: `collections/${name}.json`,
    line: 1,
    column: 1,
    component: null,
    field: 'outputs',
    message: `The lookup ${output.target} is published, and this version of Foliwake does not answer it yet.`,
    fix: 'Nothing has to be done: a later version answers it.',
  }));
}
