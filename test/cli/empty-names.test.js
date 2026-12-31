// The prerun hook of oclif that refuses an empty --site or --config (src/cli/empty-names.ts): it reads a command line
// with the flags of the chosen command, the engine's and those of @foliwake/cli, and runs none of their code.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { registerLocalRuntime } from '@foliwake/cli/local-runtime';
import { Config, Flags, settings } from '@oclif/core';

import { engineRuntime } from '../../dist/cli/engine-runtime.js';

const T = { timeout: 180_000 };
const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const SITE = '--site is empty: name the site.';
const CONFIG = '--config is empty: name the configuration file.';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-empty-names-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

let config;
before(async () => {
  settings.enableAutoTranspile = false;
  registerLocalRuntime(engineRuntime);
  config = await Config.load(CLI);
});

/** What the hook says about a command line, as { exit, stdout, stderr }; null: the command may run (never here). */
async function refusalOf(t, command, argv) {
  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  const textOf = (printed) => printed.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
  try {
    const { failures } = await config.runHook('prerun', { Command: command, argv });
    assert.deepEqual(failures, []);
    assert.equal(textOf(stdout) + textOf(stderr), '');
    return null;
  } catch (error) {
    if (error.oclif?.exit === undefined) throw error;
    return { exit: error.oclif.exit, stdout: textOf(stdout), stderr: textOf(stderr) };
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
}

const load = (id) => config.findCommand(id, { must: true }).load();

test('every command that has --site or --config refuses it empty, in both spellings', T, async (t) => {
  const plugins = new Set();
  for (const { id, pluginName } of config.commands) {
    const command = await load(id);
    const flags = { ...command.baseFlags, ...command.flags };
    for (const [name, message] of Object.entries({ site: SITE, config: CONFIG })) {
      if (flags[name] === undefined || (id === 'create' && name === 'site')) continue;
      plugins.add(pluginName);
      for (const empty of [[`--${name}=`], [`--${name}`, ''], [`--${name}`, ' \t']]) {
        const expected = { exit: 2, stdout: '', stderr: message };
        assert.deepEqual(await refusalOf(t, command, empty), expected, `${id} ${empty.join(' ')}`);
      }
    }
  }
  assert.deepEqual([...plugins].sort(), ['@foliwake/cli', 'foliwake']);
});

describe('what is a value is known from the flags of the command', T, () => {
  const refused = [
    ['asset:add', ['a.json', '--as', 'metadata', '--title', '--', '--config='], CONFIG],
    ['account:invite', ['--site', 'docs', ''], SITE],
    ['account:invite', ['--site', '', '--site', 'docs'], SITE],
    ['source:gc', ['--apply', '--site='], SITE],
    ['preview', ['--code', '--site=', '--site='], SITE],
  ];
  for (const [id, argv, message] of refused) {
    test(`refused: ${id} ${JSON.stringify(argv)}`, async (t) => {
      assert.deepEqual(await refusalOf(t, await load(id), argv), { exit: 2, stdout: '', stderr: message });
    });
  }

  const accepted = [
    ['source:gc', []],
    ['source:gc', ['--site', 'docs', '--config=a=b.json']],
    ['account:invite', ['--site', 'docs', 'blog']],
    ['asset:ls', ['--query', '--site=']],
    ['preview', ['--code', '--site=']],
    ['page:check', ['--', '--site=']],
    ['site:set', ['title', '']],
    ['create', ['x', '--site', '']],
    ['create', ['x', '--site=']],
  ];
  for (const [id, argv] of accepted) {
    test(`left to the command: ${id} ${JSON.stringify(argv)}`, async (t) => {
      assert.equal(await refusalOf(t, await load(id), argv), null);
    });
  }

  test('what does not parse is left to the command', async (t) => {
    for (const wrong of [['--site'], ['--site=', '--no-such-flag'], ['--site=', '--site=docs'], ['--site=', 'extra']]) {
      assert.equal(await refusalOf(t, await load('source:gc'), wrong), null, wrong.join(' '));
    }
  });
});

test('no code of a flag or an argument runs, and no required one is asked for', T, async (t) => {
  const ran = [];
  const code = (name) => async () => ran.push(name);
  const both = (name) => ({ parse: code(`parse ${name}`), default: code(`default ${name}`) });
  const command = {
    id: 'example',
    strict: true,
    enableJsonFlag: true,
    args: { file: { required: true, ...both('file') }, other: both('other') },
    flags: {
      site: Flags.string(both('site')),
      yes: Flags.boolean(both('yes')),
      needed: Flags.string({ required: true, defaultHelp: code('help'), ...both('needed') }),
    },
  };
  const { exit, stdout, stderr } = await refusalOf(t, command, ['a', '--yes', '--site=', '--json']);
  assert.deepEqual([exit, stderr, JSON.parse(stdout).error.code], [2, SITE, 'EMPTY_NAME']);
  assert.equal(await refusalOf(t, command, ['a', '--yes', '--site=docs']), null);
  assert.deepEqual(ran, []);
  assert.equal(typeof command.flags.site.parse, 'function');
});

describe('flags before the words of the command', T, () => {
  const run = (...args) => {
    const env = { ...process.env, NODE_NO_WARNINGS: '1', NO_COLOR: '1' };
    return spawnSync(process.execPath, [CLI, ...args], { cwd: tmp, encoding: 'utf8', timeout: 60_000, env });
  };

  test('a value that reads as another command changes nothing', () => {
    const { status, stdout, stderr } = run('--server', 'create', 'asset', 'drafts', '--site=', '--json');
    const error = { code: 'EMPTY_NAME', message: SITE, category: 'invalid', retryable: false };
    assert.deepEqual([status, JSON.parse(stdout), stderr], [2, { error }, `${SITE}\n`]);
  });

  test('`create` still takes an empty site as none', () => {
    const { status, stderr } = run(
      '--template',
      'minimal',
      'create',
      'project',
      '--site=',
      '--no-interactive',
      '--no-git',
    );
    assert.equal(status, 0, stderr);
    assert.ok(existsSync(path.join(tmp, 'project')));
  });
});
