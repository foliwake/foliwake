// Command words first for oclif, with leading flags and their values. No store needed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { commandWordsFirst } from '../../dist/cli/command-words.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');
const takesValue = (name) => ['site', 'config', 'input', 'port'].includes(name);
const IDS = new Set(['site:status', 'site:adopt', 'whoami', 'dev', 'serve', 'code:release']);
const route = (...argv) => commandWordsFirst(argv, takesValue, IDS);
const cli = (...argv) => spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });

test('command words move first; flags and values keep their order', () => {
  assert.deepEqual(route('site', 'status'), ['site', 'status']);
  assert.deepEqual(route('whoami', '--json'), ['whoami', '--json']);
  assert.deepEqual(route('--debug', 'site', 'status'), ['site', 'status', '--debug']);
  assert.deepEqual(route('--help', 'site', 'status'), ['site', 'status', '--help']);
  assert.deepEqual(route('-h', 'whoami'), ['whoami', '-h']);
  assert.deepEqual(route('--site', 'a', 'site', 'status', '--json'), ['site', 'status', '--site', 'a', '--json']);
  assert.deepEqual(route('site', '--site', 'a', 'status'), ['site', 'status', '--site', 'a']);
  assert.deepEqual(route('--site=a', 'site', 'status'), ['site', 'status', '--site=a']);
});

test('a flag value is not a command word', () => {
  assert.equal(route('--site', 'whoami', 'drafts'), null);
  assert.equal(route('--port', 'whoami'), null);
  assert.equal(route('--site', 'site', 'status'), null);
});

test('after `--` nothing selects a command, however it looks', () => {
  assert.equal(route('--', 'whoami'), null);
  assert.equal(route('--', 'site', 'status'), null);
  assert.equal(route('--', '--config', 'whoami', 'site', 'status'), null);
  assert.equal(route('--debug', '--', 'whoami'), null);
  assert.equal(route('--site', 'a', '--', 'site', 'status'), null);
  assert.equal(route('site', '--', 'status'), null);
});

test('`--` after the command words stays where it is', () => {
  assert.deepEqual(route('whoami', '--', '--config', 'x'), ['whoami', '--', '--config', 'x']);
  assert.deepEqual(route('--debug', 'site', 'status', '--', '--site', 'whoami'), ['site', 'status', '--debug', '--', '--site', 'whoami']);
});

test('`--` before the words does not reach a core command, through the real CLI', () => {
  const result = cli('--', '--config', 'whoami', 'site', 'status');
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /^Site /m);
  assert.doesNotMatch(cli('--', 'whoami').stdout, /Principal/);
});

test('words that name no command are not moved; oclif reports them', () => {
  for (const argv of [[], ['--help'], ['site'], ['site', '--help'], ['status'], ['drafts', '--json'], ['code', 'promote']]) assert.equal(route(...argv), null, argv.join(' '));
  assert.deepEqual(route('--debug', 'site', 'adopt'), ['site', 'adopt', '--debug']);
  assert.deepEqual(route('--port', '3001', 'dev'), ['dev', '--port', '3001']);
  assert.deepEqual(route('--port=3001', 'dev'), ['dev', '--port=3001']);
});

test('every command takes its flags before its words, through the real CLI', () => {
  const help = cli('--debug', 'code', 'release', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /core code\.release/);
  const dev = cli('--port', 'x', 'dev');
  assert.equal(dev.status, 2);
  assert.match(dev.stderr, /Expected an integer but received: x/);
});

test('boolean flags before the command, through the real CLI', () => {
  const debug = cli('--debug', 'whoami');
  assert.equal(debug.status, 0, debug.stderr);
  assert.match(debug.stdout, /^Principal +operator:cli$/m);
  const json = cli('--json', 'whoami');
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).principal, 'operator:cli');
});

test('help before the command is the command’s help, exit 0', () => {
  const help = cli('--help', 'site', 'status');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /core sites\.status/);
  assert.match(help.stdout, /USAGE/);
});

test('a bad flag before the command exits 2; a value before the command is consumed, and a bad configuration exits 1', () => {
  assert.equal(cli('--bogus', 'site', 'status').status, 2);
  const missing = path.join(path.dirname(CLI), 'no-such-config.json');
  const failed = cli('--config', missing, 'site', 'status');
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /SITE_CONFIG_INVALID/);
  assert.doesNotMatch(failed.stderr, /no-such-config/, 'site inference goes through the same mapping');
  const debug = cli('--debug', '--config', missing, 'site', 'status');
  assert.equal(debug.status, 1);
  assert.match(debug.stderr, /no-such-config/, '--debug shows the detail to the operator');
  const json = cli('--config', missing, 'site', 'status', '--json');
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).error.code, 'SITE_CONFIG_INVALID');
});
