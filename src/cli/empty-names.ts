// `--site "$SITE"` with an unset variable names nothing. Read as "not given" it would mean the only site, or another
// configuration, which nobody named. So the entrance of the command line refuses it, before any command is loaded.
// Where a site or a configuration is chosen, the same is refused once more (src/sites/config.ts, config-file.ts).
import type { ErrorJson } from './error-json.js';

/** What a person has to name. */
const NAMED: Record<string, string> = { '--site': 'the site', '--config': 'the configuration file' };

/** `foliwake create --site ""`: documented there as "no site is known". */
const maySiteBeEmpty = (words: readonly string[]): boolean => words[0] === 'create';

interface Given {
  /** The options of NAMED with their values, in order. */
  options: Array<{ name: string; value: string }>;
  /** What is not an option; the first ones are the command. */
  words: string[];
}

/** The arguments before `--`: after it nothing is an option. */
export function optionsPart(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
}

/** Reads the options as the parser does: `--name=value`, or the value as the next argument. */
function read(argv: readonly string[]): Given {
  const given: Given = { options: [], words: [] };
  const args = optionsPart(argv).values();
  for (const arg of args) {
    const [name = '', ...rest] = arg.split('=');
    if (!Object.hasOwn(NAMED, name)) {
      if (!arg.startsWith('-')) given.words.push(arg);
      continue;
    }
    const value = rest.length > 0 ? rest.join('=') : args.next().value;
    if (value !== undefined) given.options.push({ name, value }); // without one the parser says so
  }
  return given;
}

/** Why a command line is refused, as one line; null: it names no empty site or configuration. */
export function emptyNameIn(argv: readonly string[]): string | null {
  const { options, words } = read(argv);
  const empty = options.find(
    ({ name, value }) => value.trim() === '' && !(name === '--site' && maySiteBeEmpty(words)),
  );
  return empty === undefined ? null : `${empty.name} is empty: name ${NAMED[empty.name]}.`;
}

export const emptyNameJson = (message: string): ErrorJson => ({
  error: { code: 'EMPTY_NAME', message, category: 'invalid', retryable: false },
});
