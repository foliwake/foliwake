// A fake `docker` for the unit tests of `foliwake docker` (src/docker/): an in-memory engine with
// containers and volumes that answers the calls the commands make (`ps`, `inspect`, `volume`,
// `compose … pull|up|logs|start|stop|restart|down`, `exec`, `image inspect`), creating containers
// from the instance's real compose.yaml and .env the way Compose would. Every call is recorded
// (arguments and the environment it got) so tests can check what was passed and what was not.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import YAML from 'yaml';

export const LINK = 'http://localhost:8080/auth/api/magic-link/verify?token=fake-one-time-token';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const fail = (stderr, code = 1) => ({ code, stdout: '', stderr });

/** Whether `docker compose` is on this computer: then the fake asks it for `config` (it needs no engine). */
export const REAL_COMPOSE = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;

/** The index of the first quote `quote` in `text` from `from` that no backslash escapes, or -1. */
function closingQuote(text, quote, from) {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/**
 * A model of how Compose reads .env, for the containers the fake creates: bare values; 'single
 * quotes' (literal but \\', and over several lines until the closing quote); "double quotes" with
 * \\" and \\\\. Not a full parser: `config` asks real Compose when it is installed.
 */
function parseDotenv(text) {
  const values = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(lines[i]);
    if (!match) continue;
    let raw = match[2];
    const quote = raw[0] === "'" || raw[0] === '"' ? raw[0] : null;
    if (!quote) {
      values[match[1]] = raw;
      continue;
    }
    while (closingQuote(raw, quote, 1) === -1 && i + 1 < lines.length) {
      i++;
      raw += `\n${lines[i]}`;
    }
    const end = closingQuote(raw, quote, 1);
    assert.notEqual(end, -1, `the fake cannot model an unclosed quote: ${match[1]}`);
    const inner = raw.slice(1, end);
    values[match[1]] = quote === "'" ? inner.replace(/\\'/g, "'") : inner.replace(/\\(["\\])/g, '$1');
  }
  return values;
}

/** `docker inspect`'s NetworkSettings.Ports of a fixture's [{port, host?, containerPort?}]. */
function publishedPorts(ports) {
  const result = {};
  for (const published of ports) {
    const key = `${published.containerPort ?? 8080}/tcp`;
    result[key] = [{ HostIp: published.host ?? '127.0.0.1', HostPort: String(published.port) }];
  }
  return result;
}

/** Compose-style ${VAR:-default} substitution from the .env values. */
const substitute = (text, values) => String(text).replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, key, fallback) => values[key] || fallback || '');

export class FakeDocker {
  constructor({ compose = 'v2.29.1', server = true, images = { 'ghcr.io/foliwake/foliwake:main': 'sha256:aaaa1111' } } = {}) {
    this.composeVersion = compose;
    this.server = server;
    this.images = { ...images };
    /** Every image id the engine has had (a pulled-over image stays, untagged, with its digest). */
    this.seen = new Set(Object.values(images));
    /** Registry digests by image id: only images that came from a registry (a ref with a `/`) have one. */
    this.digests = new Map();
    for (const [ref, id] of Object.entries(images)) this.noteDigest(ref, id);
    this.containers = [];
    this.volumes = [];
    this.networks = [];
    this.calls = [];
    this.pullFails = null;
    this.upFails = null;
    this.pullTo = null;
    this.configFails = null;
    /** Values Compose is made to read differently from the file (a test of the CLI's check after a write). */
    this.configOverrides = null;
  }

  noteDigest(ref, id) {
    if (!ref.includes('/')) return;
    const repository = ref.replace(/:[^/:]+$/, '');
    this.digests.set(id, `${repository}@sha256:digest-${id.slice(7, 11)}`);
  }

  /** A container of an instance as a test fixture (labels, env, ports). */
  addContainer(options) {
    const { project, role = 'server', state = 'running', health = 'healthy', env = [], ports = [], labels = {}, ours = true } = options;
    const service = options.service ?? (role === 'jaeger' ? 'jaeger' : 'foliwake');
    const image = options.image ?? 'ghcr.io/foliwake/foliwake:main';
    const id = `c${this.containers.length + 1}`.padEnd(12, '0');
    const instanceLabels = {
      'dev.foliwake.instance': project,
      'dev.foliwake.role': role,
      'dev.foliwake.traces': 'none',
      'dev.foliwake.cli': '0.0.0',
    };
    const allLabels = {
      'com.docker.compose.project': project,
      'com.docker.compose.service': service,
      ...(ours ? instanceLabels : {}),
      ...labels,
    };
    const stateFields = { Status: state, StartedAt: '2026-11-13T10:00:00Z' };
    if (health) stateFields.Health = { Status: health };
    this.containers.push({
      Id: id,
      Name: `/${project}-${service}-1`,
      Image: this.images[image] ?? (this.seen.has(image) ? image : 'sha256:unknown'),
      Config: { Image: image, Labels: allLabels, Env: env },
      State: stateFields,
      NetworkSettings: { Ports: publishedPorts(ports) },
    });
    return id;
  }

  addNetwork(name, labels = {}) {
    this.networks.push({ Name: name, Labels: labels });
  }

  addVolume(name, labels = {}) {
    this.volumes.push({ Name: name, Labels: labels });
  }

  get runner() {
    return {
      run: async (args, call = {}) => {
        this.calls.push({ args: [...args], env: call.env ?? null });
        return this.handle([...args], call.env);
      },
      attached: async (args, call = {}) => {
        this.calls.push({ args: [...args], env: call.env ?? null, attached: true });
        return this.handle([...args], call.env).code;
      },
    };
  }

  matches(labels, filter) {
    const [key, value] = filter.replace(/^label=/, '').split(/=(.*)/s);
    return labels && Object.hasOwn(labels, key) && (value === undefined || labels[key] === value);
  }

  labelText(labels) {
    return Object.entries(labels ?? {}).map(([k, v]) => `${k}=${v}`).join(',');
  }

  handle(args, env) {
    const [first, second] = args;
    if (first === 'version') {
      if (!this.server) return fail('Cannot connect to the Docker daemon');
      return ok(JSON.stringify({ Client: {}, Server: { Version: '29.0.0' } }));
    }
    if (first === 'ps') {
      const at = args.indexOf('--filter');
      const shown = at === -1 ? this.containers : this.containers.filter((c) => this.matches(c.Config.Labels, args[at + 1]));
      const rows = shown.map((c) => ({ ID: c.Id, Names: c.Name.slice(1), Labels: this.labelText(c.Config.Labels) }));
      return ok(rows.map((row) => JSON.stringify(row)).join('\n'));
    }
    if (first === 'network' && second === 'ls') {
      return ok(this.networks.map((n) => JSON.stringify({ Name: n.Name, Labels: this.labelText(n.Labels) })).join('\n'));
    }
    if (first === 'container' && second === 'inspect') return ok(JSON.stringify(args.slice(2).map((id) => this.containers.find((c) => c.Id === id))));
    if (first === 'volume' && second === 'ls') {
      const at = args.indexOf('--filter');
      const list = at === -1 ? this.volumes : this.volumes.filter((v) => this.matches(v.Labels, args[at + 1]));
      return ok(list.map((v) => JSON.stringify({ Name: v.Name, Labels: this.labelText(v.Labels) })).join('\n'));
    }
    if (first === 'volume' && second === 'inspect') return ok(JSON.stringify(args.slice(2).map((name) => this.volumes.find((v) => v.Name === name))));
    if (first === 'volume' && second === 'rm') {
      this.volumes = this.volumes.filter((v) => v.Name !== args[2]);
      return ok(args[2]);
    }
    if (first === 'image' && second === 'inspect') {
      const ref = args.at(-1);
      const id = this.images[ref] ?? (this.seen.has(ref) ? ref : null);
      if (!id) return fail(`No such image: ${ref}`);
      if (!args.includes('json')) return ok(id);
      const digest = this.digests.get(id);
      return ok(JSON.stringify([{ Id: id, RepoDigests: digest ? [digest] : [] }]));
    }
    if (first === 'exec') {
      const email = args[args.indexOf('--email') + 1];
      return ok(`One-time sign-in link for ${email} (15 minutes): ${LINK}\n`);
    }
    if (first === 'compose') return this.compose(args.slice(1), env);
    if (['create', 'start', 'cp', 'rm'].includes(first)) return this.helper(args);
    return fail(`fake docker: unexpected ${args.join(' ')}`);
  }

  /**
   * The helper containers of `docker backup|restore` (src/docker/backup.ts): `create` records one with its
   * command, `start -a` runs it (`helperFails`: its stderr), `cp` out writes `archive` to the host file.
   */
  helper(args) {
    const [verb] = args;
    this.helpers ??= new Map();
    if (verb === 'create') {
      const name = args[args.indexOf('--name') + 1];
      this.helpers.set(name, { args: args.slice(1), started: false, removed: false });
      return ok(name);
    }
    if (verb === 'start') {
      const helper = this.helpers.get(args.at(-1));
      if (!helper) return fail(`No such container: ${args.at(-1)}`);
      helper.started = true;
      return this.helperFails ? fail(this.helperFails) : ok('done\n');
    }
    if (verb === 'cp') {
      const [from, to] = args.slice(1);
      if (from.includes(':/')) writeFileSync(to, this.archive ?? 'fake archive');
      this.copied = [...(this.copied ?? []), { from, to }];
      return ok();
    }
    const helper = this.helpers.get(args.at(-1));
    if (helper) helper.removed = true;
    return ok();
  }

  compose(args, env) {
    if (args[0] === 'version') {
      if (!this.composeVersion) return fail("docker: 'compose' is not a docker command.");
      return ok(JSON.stringify({ version: this.composeVersion }));
    }
    const project = args[args.indexOf('-p') + 1];
    const file = args.includes('-f') ? args[args.indexOf('-f') + 1] : null;
    const envFile = args.includes('--env-file') ? args[args.indexOf('--env-file') + 1] : null;
    const verbs = ['pull', 'up', 'logs', 'start', 'stop', 'restart', 'down', 'config', 'exec'];
    const takesValue = ['-p', '-f', '--env-file', '--project-directory'];
    const verb = args.find((word, i) => verbs.includes(word) && !takesValue.includes(args[i - 1]));
    if (verb === 'pull') {
      if (this.pullFails) return fail(this.pullFails);
      const values = parseDotenv(readFileSync(envFile, 'utf8'));
      if (this.pullTo) {
        this.images[values.FOLIWAKE_IMAGE] = this.pullTo;
        this.seen.add(this.pullTo);
        this.noteDigest(values.FOLIWAKE_IMAGE, this.pullTo);
      }
      return ok();
    }
    if (verb === 'config') return this.config(args, file, envFile, env);
    if (verb === 'exec') {
      this.execs = [...(this.execs ?? []), args.slice(args.indexOf('exec') + 1)];
      return this.execFails ? fail(this.execFails) : ok('mytest: refreshed\n');
    }
    if (verb === 'up') {
      if (this.upFails) return fail(this.upFails);
      return this.up(project, file, parseDotenv(readFileSync(envFile, 'utf8')));
    }
    const mine = this.containers.filter((c) => c.Config.Labels['com.docker.compose.project'] === project);
    if (verb === 'logs') {
      const lines = [
        'Foliwake is ready at http://localhost:8080/ (listening on 0.0.0.0:8080; data in /data)',
        `Owner you@example.com: one-time sign-in link (15 minutes; a new one at every start until the owner has signed in): ${LINK}`,
        'CLI: foliwake login http://localhost:8080',
      ];
      return ok(`${lines.join('\n')}\n`);
    }
    if (verb === 'stop') for (const c of mine) c.State.Status = 'exited';
    if (verb === 'start' || verb === 'restart') for (const c of mine) c.State.Status = 'running';
    if (verb === 'down') {
      this.containers = this.containers.filter((c) => !mine.includes(c));
      this.networks = this.networks.filter((n) => n.Labels['com.docker.compose.project'] !== project);
    }
    return ok();
  }

  /** `compose config --format json`: real Compose's answer when it is installed, else the fake's model. */
  config(args, file, envFile, env) {
    if (this.configFails) return fail(this.configFails);
    const answer = REAL_COMPOSE ? this.realConfig(args, env) : this.modelConfig(file, envFile);
    if (answer.code !== 0 || !this.configOverrides) return answer;
    const config = JSON.parse(answer.stdout);
    Object.assign(config.services.foliwake.environment, this.configOverrides);
    return ok(JSON.stringify(config));
  }

  realConfig(args, env) {
    try {
      return ok(execFileSync('docker', ['compose', ...args], { env: env ?? process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch (error) {
      return fail(String(error.stderr ?? error.message));
    }
  }

  modelConfig(file, envFile) {
    const compose = YAML.parse(readFileSync(file, 'utf8'), { merge: true });
    const values = parseDotenv(readFileSync(envFile, 'utf8'));
    const services = {};
    for (const [service, spec] of Object.entries(compose.services)) {
      const environment = {};
      for (const entry of this.serviceEnv(spec, values, path.dirname(file))) {
        const at = entry.indexOf('=');
        environment[entry.slice(0, at)] = entry.slice(at + 1).replaceAll('$', '$$$$');
      }
      services[service] = { environment };
    }
    return ok(JSON.stringify({ services }));
  }

  /** As Compose: env_file entries first (relative to the project folder), `environment` wins. */
  serviceEnv(spec, values, folder) {
    const env = {};
    for (const file of spec.env_file ?? []) Object.assign(env, parseDotenv(readFileSync(path.join(folder, file), 'utf8')));
    for (const [key, value] of Object.entries(spec.environment ?? {})) env[key] = substitute(value, values);
    return Object.entries(env).map(([key, value]) => `${key}=${value}`);
  }

  up(project, file, values) {
    const compose = YAML.parse(readFileSync(file, 'utf8'), { merge: true });
    this.containers = this.containers.filter((c) => c.Config.Labels['com.docker.compose.project'] !== project);
    for (const [service, spec] of Object.entries(compose.services)) {
      const image = substitute(spec.image, values);
      const env = this.serviceEnv(spec, values, path.dirname(file));
      const ports = (spec.ports ?? []).map((text) => {
        const [host, port, inner] = substitute(text, values).split(':');
        return { host, port: Number(port), containerPort: Number(inner) };
      });
      const role = spec.labels['dev.foliwake.role'];
      this.addContainer({ project, service, role, image, env, ports, labels: spec.labels });
    }
    for (const [name, spec] of Object.entries(compose.volumes ?? {})) {
      const volume = `${project}_${name}`;
      if (this.volumes.some((v) => v.Name === volume)) continue;
      this.addVolume(volume, { 'com.docker.compose.project': project, ...(spec?.labels ?? {}) });
    }
    const network = `${project}_default`;
    if (!this.networks.some((n) => n.Name === network)) {
      this.addNetwork(network, { 'com.docker.compose.project': project, ...(compose.networks?.default?.labels ?? {}) });
    }
    return ok();
  }
}

/** A context for the commands: the fake engine, a temporary settings folder, captured output. */
export function fakeContext({ docker = new FakeDocker(), interactive = false, answers = [], env = {}, busy = [] } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-docker-test-'));
  const out = [];
  const err = [];
  const asked = [];
  const next = (message) => {
    asked.push(message);
    if (!answers.length) throw new Error(`unexpected question: ${message}`);
    return answers.shift();
  };
  const ctx = {
    docker: docker.runner,
    env: { FOLIWAKE_CONFIG_DIR: dir, PATH: process.env.PATH, ...env },
    out: (line = '') => out.push(line),
    err: (line = '') => err.push(line),
    interactive,
    prompts: { input: process.stdin, output: process.stdout },
    cliVersion: '0.0.0-test',
    portFree: async (_host, port) => !busy.includes(port),
    openBrowser: (url) => out.push(`(browser) ${url}`),
    asker: {
      intro: () => {},
      text: async (message, { initial } = {}) => {
        const value = next(message);
        return value === '' && initial !== undefined ? initial : value;
      },
      secret: async (message) => next(message),
      select: async (message) => next(message),
      confirm: async (message) => next(message),
    },
  };
  return { ctx, docker, dir, out, err, asked, text: () => [...out, ...err].join('\n'), remove: () => rmSync(dir, { recursive: true, force: true }) };
}
