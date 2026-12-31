// `foliwake --version`: the engine, and the open CLI (@foliwake/cli) whose commands it runs.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { engineIdentity } from '../shared/engine-identity.js';

function commandLineVersion(): string {
  const file = createRequire(import.meta.url).resolve('@foliwake/cli/package.json');
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

export const versionLine = (): string =>
  `foliwake engine ${engineIdentity().version}, command line ${commandLineVersion()}`;
