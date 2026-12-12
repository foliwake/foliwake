// TEST-ONLY: the google-docs plugin as a deployment installs it. The plugin
// imports its runtime constants from `foliwake/plugin-api` (a peer of the
// engine), so it is loaded from a temporary deployment directory:
// node_modules/@foliwake/google-docs (a copy of plugins/google-docs) next to
// node_modules/foliwake → this repository (as test/sources/helpers.js
// installPlugins does for the fixture plugins). Removed when the process exits.
import '../../isolate-ledger.js';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const deployment = mkdtempSync(path.join(os.tmpdir(), 'foliwake-gdocs-plugin-'));
process.on('exit', () => rmSync(deployment, { recursive: true, force: true }));
const modules = path.join(deployment, 'node_modules');
mkdirSync(path.join(modules, '@foliwake'), { recursive: true });
/** The installed plugin package directory. */
export const pluginDir = path.join(modules, '@foliwake', 'google-docs');
cpSync(path.join(REPO, 'plugins', 'google-docs'), pluginDir, { recursive: true, filter: (src) => !src.split(path.sep).includes('node_modules') });
symlinkSync(REPO, path.join(modules, 'foliwake'), 'dir');

const load = (relative) => import(pathToFileURL(path.join(pluginDir, relative)).href);
const index = await load('dist/index.js');
/** dist/http.js of the installed copy (rate-limit helpers). */
export const http = await load('dist/http.js');
/** dist/media.js of the installed copy (image host checks). */
export const media = await load('dist/media.js');
export const { createPlugin, descriptor } = index;
