// CLI argument handling: every command is an oclif command; command lines are
// validated before any store access, per-command help, actionable errors
// without stack traces unless --debug.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { serveProblem } from '../../dist/cli/process/serve.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT } from './helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
// An endpoint nothing listens on: any store access would fail loudly.
const NO_STORE = { ...process.env, FOLIWAKE_S3_ENDPOINT: 'http://127.0.0.1:1', NODE_NO_WARNINGS: '1' };

async function cli(args, env = NO_STORE) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], { cwd: PROJECT_ROOT, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

describe('CLI argument handling', () => {
  let dir;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-cli-'));
    const { file } = await writeSiteConfig(dir, { endpoint: NO_STORE.FOLIWAKE_S3_ENDPOINT, code: { root: PROJECT_ROOT, repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: path.join(PROJECT_ROOT, 'content') } }], env: NO_STORE });
    NO_STORE.FOLIWAKE_CONFIG = file;
  });
  after(() => rm(dir, { recursive: true, force: true }));

  test('per-command help shows only that command, with examples', async () => {
    const result = await cli(['publish', '--help']);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^Publish selected pages to the live site\n\nUSAGE\n {2}\$ foliwake publish PAGES/);
    assert.match(result.stdout, /EXAMPLES\n {2}\$ foliwake publish help/);
    assert.doesNotMatch(result.stdout, /rollback|serve/);
  });

  test('missing arguments are reported before contacting the store', async () => {
    const result = await cli(['publish']);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /Missing 1 required arg:[\s›]*pages/);
    assert.doesNotMatch(result.stderr, /store|fetch failed/i);
  });

  test('--expect takes a preview release or a branch host target, nothing else', async () => {
    const release = `sr_${'1'.repeat(32)}`;
    const usage = /--expect must be the reviewed preview release ID \(sr_<32 hex>\)[^\n]*X-Publish-Expect/;
    for (const bad of ['latest', `${release}@`, `${release}@cd_short`]) {
      const result = await cli(['publish', 'home', '--expect', bad]);
      assert.equal(result.code, 2, bad);
      assert.match(result.stderr, usage);
    }
    for (const good of [release, `${release}@cd_${'2'.repeat(64)}`]) {
      const result = await cli(['publish', 'home', '--expect', good]);
      assert.notEqual(result.code, 0, good);
      assert.doesNotMatch(result.stderr, usage);
    }
  });

  test('options that do not belong to a command are rejected', async () => {
    for (const args of [['dev', '--json'], ['serve', 'live', '--wait'], ['page', 'check', '--preview'], ['page', 'changes', '--wait'], ['code', 'prepare', '--wait']]) {
      const result = await cli(args);
      assert.equal(result.code, 2, args.join(' '));
      assert.match(result.stderr, new RegExp(`Nonexistent flag: ${args.at(-1)}`));
    }
  });

  test('serve targets and option combinations are validated', async () => {
    assert.equal((await cli(['serve'])).code, 2);
    const unknown = await cli(['serve', 'everything']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Expected everything to be one of: live, preview, all/);
    assert.match(serveProblem({ target: 'live', previewHost: '0.0.0.0' }), /applies to preview/);
    assert.match(serveProblem({ target: 'all', port: 1 }), /--live-port and --preview-port/);
    assert.match(serveProblem({ target: 'live', livePort: 1 }), /apply to `serve all`/);
    assert.match(serveProblem({ target: 'preview', tlsCert: 'a' }), /given together/);
    assert.equal(serveProblem({ target: 'all', livePort: 9000, previewPort: 9001 }), null);
    const combined = await cli(['serve', 'all', '--port', '1']);
    assert.equal(combined.code, 2);
    assert.match(combined.stderr, /--live-port and --preview-port/);
    assert.match((await cli(['dev', '--port', 'x'])).stderr, /Expected an integer but received: x/);
  });

  test('positional counts are enforced', async () => {
    const missing = await cli(['code', 'rollback']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Name the code release to go back to/);
    const extra = await cli(['code', 'rollback', 'a', 'b']);
    assert.equal(extra.code, 2);
    assert.match(extra.stderr, /Unexpected argument: b/);
  });

  test('an unreachable store gives an actionable message; --debug adds the stack', async () => {
    const plain = await cli(['preview']);
    assert.equal(plain.code, 1);
    assert.match(plain.stderr, /Cannot reach the store .* Start it with `pnpm store:up`\./);
    assert.match(plain.stderr, /Run again with --debug for details\./);
    assert.doesNotMatch(plain.stderr, /\n\s+at /);
    const debug = await cli(['preview', '--debug']);
    assert.match(debug.stderr, /\n\s+at /);
    const core = await cli(['page', 'changes']);
    assert.equal(core.code, 1);
    assert.match(core.stderr, /STORE_UNAVAILABLE: The storage of this site cannot be reached\./);
    assert.doesNotMatch(core.stderr, /\n\s+at /);
    assert.match((await cli(['page', 'changes', '--debug'])).stderr, /\n\s+at /);
  });

  test('unreadable TLS files stop `serve all` before any listener starts', async () => {
    const net = await import('node:net');
    const free = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
    const result = await cli(['serve', 'all', '--live-port', String(free), '--preview-port', '0', '--tls-cert', '/nonexistent/cert.pem', '--tls-key', '/nonexistent/key.pem']);
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /Cannot read the TLS certificate \/nonexistent\/cert\.pem \(ENOENT\)/);
    assert.doesNotMatch(result.stderr, /store/i, 'inputs are checked before connecting to the store');
    // The process has exited and the live port is free.
    await new Promise((resolve, reject) => {
      const server = net.createServer().once('error', reject).listen(free, '127.0.0.1', () => server.close(resolve));
    });
  });

  test('a command that acts on a site, with no configuration: one clear error, exit 1, before anything else', async () => {
    const { FOLIWAKE_CONFIG: _none, ...noConfig } = NO_STORE;
    for (const args of [['page', 'check'], ['dev'], ['source', 'list'], ['source', 'sync'], ['page', 'changes'], ['preview'], ['publish', 'home'], ['operation', 'recover'], ['branch', 'list'], ['code', 'prepare'], ['serve', 'all'], ['site', 'list'], ['site', 'status']]) {
      const result = await cli(args, noConfig);
      assert.equal(result.code, 1, args.join(' '));
      const text = result.stderr.replace(/\s*›\s*|\s+/g, ' ');
      assert.match(text, /CONFIG_REQUIRED: This command needs a project configuration: pass --config <file>, set FOLIWAKE_CONFIG, or run it in a folder with foliwake\.config\.json\. To create one, run `foliwake admin --config foliwake\.config\.json --create` or follow docs\/quickstart\.md\./, args.join(' '));
    }
    assert.equal((await cli(['source', 'plugins', '--json'], noConfig)).code, 0, 'plugins names no site');
    assert.equal((await cli(['publish', '--help'], noConfig)).code, 0, 'help needs no site');
    const json = await cli(['site', 'status', '--json'], noConfig);
    assert.equal(JSON.parse(json.stdout).error.code, 'CONFIG_REQUIRED');
  });

  test('the main help lists the topics and the top-level commands; the old names are gone', async () => {
    const result = await cli([]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /TOPICS[\s\S]*\n {2}code +Code releases[\s\S]*COMMANDS[\s\S]*\n {2}dev +[\s\S]*\n {2}serve +/);
    for (const old of [['code', 'promote'], ['accept-ownership'], ['status'], ['sync'], ['recover'], ['migrate', 'prepare']]) {
      const gone = await cli([...old, '--help']);
      assert.notEqual(gone.code, 0, old.join(' '));
      assert.match(gone.stderr, /command .* not found/i, old.join(' '));
    }
  });
});
