// `foliwake create`: the questions, asked only in a terminal and only for what
// the command line left open (like create-vite). @clack/prompts draws them;
// Ctrl+C or Escape cancels the whole run before anything is written.
import type { Readable, Writable } from 'node:stream';

import { confirm, intro, isCancel, select, text } from '@clack/prompts';

import { CreateCancelled, DEFAULT_FOLDER, DEFAULT_NEW_SERVER, DEFAULT_TEMPLATE, type ExistingFiles, type ServerEntry, type TemplateName, folderProblem, siteIdProblem } from './options.js';

export interface PromptStreams {
  input: Readable;
  output: Writable;
}

function answered<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new CreateCancelled();
  return value as Exclude<T, symbol>;
}

export function welcome(io: PromptStreams): void {
  intro('Create a Foliwake site', io);
}

export async function askFolder(io: PromptStreams): Promise<string> {
  const value = answered(await text({ ...io, message: 'Project folder', placeholder: DEFAULT_FOLDER, defaultValue: DEFAULT_FOLDER, validate: (v) => (v ? (folderProblem(v) ?? undefined) : undefined) }));
  return value === '' ? DEFAULT_FOLDER : value;
}

/** The folder has files: cancel, remove them (.git kept) or add next to them. */
export async function askExisting(io: PromptStreams, shown: string, entries: readonly string[]): Promise<ExistingFiles> {
  const listed = entries.slice(0, 4).join(', ') + (entries.length > 4 ? ', …' : '');
  const choice = answered(
    await select<ExistingFiles | 'cancel'>({
      ...io,
      message: `${shown === '.' ? 'The current folder' : `Folder "${shown}"`} is not empty (${listed}). What now?`,
      initialValue: 'cancel',
      options: [
        { value: 'cancel', label: 'Cancel' },
        { value: 'clear', label: 'Remove the existing files and continue', hint: '.git is kept' },
        { value: 'keep', label: 'Keep them and add the project next to them', hint: 'stops if a file would be replaced' },
      ],
    }),
  );
  if (choice === 'cancel') throw new CreateCancelled();
  return choice;
}

export async function askTemplate(io: PromptStreams): Promise<TemplateName> {
  return answered(
    await select<TemplateName>({
      ...io,
      message: 'Template',
      initialValue: DEFAULT_TEMPLATE,
      options: [
        { value: 'minimal', label: 'minimal', hint: 'one page, one block' },
        { value: 'examples', label: 'examples', hint: 'two pages, three blocks, one with JavaScript' },
      ],
    }),
  );
}

export async function askSiteId(io: PromptStreams): Promise<string | null> {
  const value = answered(await text({ ...io, message: 'Site id on your Foliwake server (optional; Enter to skip)', placeholder: 'skip', validate: (v) => (v ? (siteIdProblem(v) ?? undefined) : undefined) }));
  return value ? value : null;
}

export async function askReact(io: PromptStreams): Promise<boolean> {
  return answered(await confirm({ ...io, message: 'Add React support? (React vendored in scripts/vendor/, no npm install, and a React example block)', initialValue: false }));
}

export async function askStorybook(io: PromptStreams): Promise<boolean> {
  return answered(await confirm({ ...io, message: 'Add Storybook for your blocks? (npm packages, installed by you later)', initialValue: false }));
}

export async function askGit(io: PromptStreams): Promise<boolean> {
  return answered(await confirm({ ...io, message: 'Create a Git repository and the first commit?', initialValue: true }));
}

const OTHER = '\0other';
const NOT_NOW = '\0no';

/** A server in a list: its title or origin, then its account and "last used", or "sign in". */
export function serverChoiceLabel(server: ServerEntry): string {
  const notes = server.signedIn ? [server.account, server.lastUsed ? 'last used' : null].filter(Boolean).join(' · ') : 'sign in';
  const name = server.title ?? server.origin;
  return notes ? `${name} — ${notes}` : name;
}

/**
 * «Connect to a Foliwake server?»: each server signed in to, those signed out of and Foliwake
 * Cloud ("sign in"), "Another server…" (an address; http://localhost:8080 offered when no server
 * of one's own is known) and "Not now". Null: not now, or cancelled (the project is already
 * created). `origin` checks an address (throws with the reason).
 */
export async function askServer(io: PromptStreams, servers: readonly ServerEntry[], origin: (typed: string) => string, { message = 'Connect to a Foliwake server?', allowOther = true }: { message?: string; allowOther?: boolean } = {}): Promise<string | null> {
  const own = servers.filter((server) => server.signedIn || !server.title);
  const fallback = own.length ? undefined : DEFAULT_NEW_SERVER;
  const options: Array<{ value: string; label: string; hint?: string }> = servers.map((server) => ({ value: server.origin, label: serverChoiceLabel(server) }));
  if (allowOther) options.push({ value: OTHER, label: 'Another server…', ...(fallback ? { hint: fallback } : {}) });
  options.push({ value: NOT_NOW, label: 'Not now' });
  const initial = servers.find((server) => server.lastUsed) ?? servers.find((server) => server.signedIn) ?? own[0];
  const choice = await select<string>({ ...io, message, initialValue: initial?.origin ?? (allowOther ? OTHER : NOT_NOW), options });
  if (isCancel(choice) || choice === NOT_NOW) return null;
  if (choice !== OTHER) return choice;
  const check = (value: string | undefined): string | undefined => {
    if (!value) return fallback ? undefined : 'Give the server address, e.g. https://foliwake.example';
    try {
      origin(value);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  };
  const typed = await text({ ...io, message: 'Server address', placeholder: fallback ?? 'https://foliwake.example', ...(fallback ? { defaultValue: fallback } : {}), validate: check });
  if (isCancel(typed)) return null;
  return origin(typed || (fallback as string));
}

/** After the server is chosen and signed in to: a new site (admins only), an existing one, or not now. */
export async function askConnect(io: PromptStreams, { server, site, mayCreate, sites }: { server: string; site: string; mayCreate: boolean; sites: readonly string[] }): Promise<{ create: string } | { link: string } | null> {
  const options: Array<{ value: string; label: string; hint?: string }> = [];
  if (mayCreate) options.push({ value: 'create', label: `Create a new site "${site}"` });
  if (sites.length) options.push({ value: 'link', label: 'Link an existing site', hint: `${sites.length} you may develop` });
  options.push({ value: 'no', label: 'Not now' });
  const choice = await select<string>({ ...io, message: `Site on ${server}`, initialValue: options[0].value, options });
  if (isCancel(choice) || choice === 'no') return null;
  if (choice === 'create') return { create: site };
  const picked = await select<string>({ ...io, message: 'Which site?', options: sites.map((id) => ({ value: id, label: id })) });
  return isCancel(picked) ? null : { link: picked };
}
