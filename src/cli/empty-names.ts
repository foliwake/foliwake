// The prerun hook of oclif (package.json): it runs when a command is chosen, the engine's or one of @foliwake/cli, and
// before that command does anything. `--site "$SITE"` with an unset variable names nothing. Read as "not given" it
// would mean the only site, or another configuration, which nobody named. So an empty name is refused here.
// Where a site or a configuration is chosen, the same is refused once more (src/sites/config.ts, config-file.ts).
import { type Command, Flags, type Hook, type Interfaces, Parser } from '@oclif/core';

import { ConfigEmptyError } from '../sites/config-required.js';
import { EmptySiteError } from '../sites/config-types.js';
import { errorJson } from './error-json.js';

type Flag = Interfaces.FlagInput[string];
type Values = Record<string, unknown>;

/** What decides how the words of a command line are read, and nothing that runs code or reads the environment. */
function shapeOf(flag: Flag): Flag {
  const { name, char, aliases, charAliases } = flag;
  const names = { name, char, aliases, charAliases };
  if (flag.type === 'boolean') return { ...names, type: 'boolean', allowNo: flag.allowNo } as Flag;
  const { multiple, multipleNonGreedy, delimiter, options } = flag;
  return { ...names, type: 'option', multiple, multipleNonGreedy, delimiter, options } as Flag;
}

const shapesOf = (flags: Interfaces.FlagInput): Interfaces.FlagInput =>
  Object.fromEntries(Object.entries(flags).map(([name, flag]) => [name, shapeOf(flag)]));

/** An argument as it is written: a missing one is not read from stdin, where the command itself will look for it. */
const PLAIN_ARG = { type: 'option', input: [], ignoreStdin: true, parse: async (input: string) => input };

/** The arguments only count here: too many are the command's to refuse. */
function argsOf(command: Command.Class): { args: Interfaces.ArgInput; strict: boolean } {
  const args = Object.entries(command.args);
  const takesMore = !command.strict || args.some(([, arg]) => arg.multiple);
  const plain = args.map(([name]) => [name, { ...PLAIN_ARG, name }]);
  return { args: Object.fromEntries(plain) as Interfaces.ArgInput, strict: !takesMore };
}

/** The flags of a command line, read by oclif with the command's own flags; null: the command itself will refuse it. */
async function valuesOf(command: Command.Class, argv: string[]): Promise<Values | null> {
  const json: Interfaces.FlagInput = command.enableJsonFlag ? { json: Flags.boolean() } : {};
  const flags = shapesOf({ ...json, ...command.baseFlags, ...command.flags });
  try {
    return (await Parser.parse(argv, { flags, ...argsOf(command) })).flags;
  } catch {
    return null;
  }
}

/** Also one of several values. */
const isBlank = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(isBlank) : typeof value === 'string' && value.trim() === '';

/** `foliwake create --site ""` is documented as "no site is known". */
const maySiteBeEmpty = (command: Command.Class): boolean => command.id === 'create';

function emptyName(command: Command.Class, values: Values): Error | null {
  if (isBlank(values.site) && !maySiteBeEmpty(command)) return new EmptySiteError();
  return isBlank(values.config) ? new ConfigEmptyError() : null;
}

const refuseEmptyNames: Hook.Prerun = async function ({ Command: command, argv }) {
  const values = await valuesOf(command, argv);
  const refusal = values && emptyName(command, values);
  if (!values || !refusal) return;
  if (values.json === true) console.log(JSON.stringify(await errorJson(refusal), null, 2));
  console.error(refusal.message);
  this.exit(2); // as for every wrong command line
};

export default refuseEmptyNames;
