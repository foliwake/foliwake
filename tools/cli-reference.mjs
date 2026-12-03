#!/usr/bin/env node
// Generates the command sections of website/reference/cli.md from the oclif commands:
// `pnpm cli:reference`. Text outside the markers is hand-written.
// test/build/cli-reference.test.js fails when the file is out of date.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Config, settings } from '@oclif/core';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REFERENCE = path.join(REPO, 'website/reference/cli.md');

// Outside code spans, `<` and `>` as entities: VitePress compiles Markdown as Vue, and a bare `<port>` is an unclosed element.
const html = (text) => text.split('`').map((part, i) => (i % 2 ? part : part.replaceAll('<', '&lt;').replaceAll('>', '&gt;'))).join('`');
const cell = (text = '') => html(String(text).replaceAll('|', '\\|').replace(/\s+/g, ' '));

function flagRow(name, flag) {
  const value = flag.type === 'option' ? ` <${flag.helpValue ?? 'value'}>` : '';
  return `| \`--${name}${value}\` | ${cell(flag.description)} |`;
}

/** Commands that start a server and keep running: not core operations, listed in their own section. */
export const SERVER_PROCESSES = new Set(['admin', 'api:serve', 'dev', 'integration:serve', 'serve', 'server']);

async function registerEngine() {
  const { registerLocalRuntime } = await import('@foliwake/cli/local-runtime');
  const { engineRuntime } = await import('../dist/cli/engine-runtime.js');
  registerLocalRuntime(engineRuntime);
}

function commandSection(command, bin) {
  const words = command.id.replaceAll(':', ' ');
  const args = Object.keys(command.args ?? {}).map((name) => ` [${name.toUpperCase()}]`).join('');
  const about = [command.summary, command.description].filter(Boolean).map(cell);
  const lines = [`### \`${bin} ${words}\``, '', ...about.flatMap((text) => [text, '']), '```text', `${bin} ${words}${args} [flags]`, '```', ''];
  const flags = Object.entries(command.flags ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (flags.length) lines.push('| Flag | Description |', '| --- | --- |', ...flags.map(([name, flag]) => flagRow(name, flag)), '');
  const examples = (command.examples ?? []).map((example) => (typeof example === 'string' ? example : example.command).replaceAll('<%= config.bin %>', bin));
  if (examples.length) lines.push('```bash', ...examples, '```', '');
  return lines.join('\n');
}

function replaceBetween(text, name, body) {
  const start = `<!-- ${name} -->`;
  const end = `<!-- ${name}stop -->`;
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (from === -1 || to === -1) throw new Error(`${REFERENCE} has lost its ${name} markers`);
  return `${text.slice(0, from + start.length)}\n\n${body.trim()}\n\n${text.slice(to)}`;
}

/** The whole file as it should be, given what it says now. */
export async function renderReference(current) {
  // The engine runs from dist/; oclif must not look for TypeScript sources beside it.
  settings.enableAutoTranspile = false;
  // The commands of @foliwake/cli (a plugin) as this engine runs them: its runtime registered first.
  await registerEngine();
  const config = await Config.load({ root: REPO });
  const all = [...config.commands].sort((a, b) => a.id.localeCompare(b.id));
  const section = (commands) => commands.map((command) => commandSection(command, config.bin)).join('\n');
  const withCommands = replaceBetween(current, 'commands', section(all.filter((command) => !SERVER_PROCESSES.has(command.id))));
  return replaceBetween(withCommands, 'processes', section(all.filter((command) => SERVER_PROCESSES.has(command.id))));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(REFERENCE, await renderReference(readFileSync(REFERENCE, 'utf8')));
}
