#!/usr/bin/env node
// Renders the local Varnish configuration for `pnpm cache:up`: VCL pointing at
// the live origin port and a random purge token shared with the CLI.
//
// With a project configuration (`--config <file>` or FOLIWAKE_CONFIG; Phase
// 4M) it renders the multi-site VCL instead: every configured site's live
// hosts, each with its own purge token (`site.cache.purgeTokenEnv`, else
// `<stateDir>/cache/purge-token`, generated once). The output path stays
// .foliwake/cache/default.vcl so docker-compose.yml is unchanged.
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Env } from '@foliwake/release-formats/brand';
import { type VclSite, renderSitesVcl } from './varnish.js';
import { purgeToken, writeVcl } from './vcl-files.js';

function configFileArgument(argv: string[], env: Env): string | null {
  const index = argv.indexOf('--config');
  if (index !== -1) {
    if (!argv[index + 1]) throw new Error('--config needs a file');
    return argv[index + 1];
  }
  const inline = argv.find((arg) => arg.startsWith('--config='));
  return inline ? inline.slice('--config='.length) : (env.FOLIWAKE_CONFIG || null);
}

// `pnpm cache:up -- --config <file>` passes a bare `--` and the arguments
// here; `--up` (from the package script) then starts the Varnish service.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2).filter((arg) => arg !== '--');
const up = argv.includes('--up');
const unknown = argv.filter((arg, i) => arg !== '--up' && arg !== '--config' && argv[i - 1] !== '--config' && !arg.startsWith('--config='));
if (unknown.length) {
  console.error(`Unknown argument(s): ${unknown.join(' ')}. Usage: pnpm cache:up -- --config <file>`);
  process.exit(2);
}
// Relative config paths are relative to where pnpm was invoked.
const invokedFrom = process.env.INIT_CWD || process.cwd();
// The VCL lives next to docker-compose.yml, which mounts ./.foliwake/cache/default.vcl.
const defaultVcl = path.join(ROOT, '.foliwake', 'cache', 'default.vcl');
const vclOutput = process.env.FOLIWAKE_CACHE_VCL_OUTPUT || defaultVcl;
// The default location, or a directory this run creates, is made 0700; an
// existing custom directory is only checked (it may be shared, e.g. /tmp).
const protectDir = vclOutput === defaultVcl || !(await stat(path.dirname(vclOutput)).then(() => true, () => false));
const configFile = configFileArgument(argv, process.env);
if (!configFile) {
  console.error('This needs a project configuration: pnpm cache:up -- --config <file> (or FOLIWAKE_CONFIG). docs/quickstart.md says how to create one.');
  process.exit(2);
}
const { loadProjectConfig } = await import('../sites/config.js');
const project = await loadProjectConfig({ file: path.resolve(invokedFrom, configFile), env: process.env });
const sites: VclSite[] = [];
for (const site of project.sites.values()) {
  sites.push({ id: site.id, hosts: site.liveHosts, purgeToken: await purgeToken(site.cache) });
}
await writeVcl(vclOutput, await renderSitesVcl({ backendPort: project.livePort, sites }), { protectDir });
console.log(`Multi-site Varnish config written for live origin port ${project.livePort} (${sites.map((s) => s.id).join(', ')}); cache on ${project.cacheUrl}.`);

if (up) {
  const child = spawn('docker', ['compose', '--profile', 'cache', 'up', '-d', 'varnish'], { cwd: ROOT, stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 1));
  child.on('error', (error) => {
    console.error(`Cannot start Docker: ${error.message}`);
    process.exit(1);
  });
}
