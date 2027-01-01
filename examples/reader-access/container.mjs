// The one container of the demonstration: the standard Foliwake image with a volume of its own. The site is in the
// volume, so a run changes nothing in this folder.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const SITE = 'readers';
const READY = 'Foliwake is ready at ';
/** The label of an image that says which source it was built from. */
const REVISION = 'org.opencontainers.image.revision';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options });
}

/** What a command printed when it may fail; null then. */
function tried(args) {
  try {
    return docker(args);
  } catch {
    return null;
  }
}

/** The configuration of a server with one site, whose code and pages are a folder of the volume. */
function configuration(port) {
  return {
    version: 1,
    sites: [
      {
        id: SITE,
        code: { root: '/data/site', repository: null },
        sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '/data/site/content' } }],
        storage: { endpoint: 'file:///data/storage', bucket: SITE },
        stateDir: '/data/state/readers',
        liveHosts: [`${SITE}.live.localhost`],
        liveUrl: `http://${SITE}.live.localhost:${port}`,
        previewBaseHost: `${SITE}.preview.localhost`,
        previewTokenEnv: 'READERS__PREVIEW_TOKEN',
      },
    ],
  };
}

/** The demonstration under `name` on 127.0.0.1:`port`. Its image has the same name. */
export function demoContainer({ name, port }) {
  const volume = `${name}-data`;
  const origin = `http://${SITE}.live.localhost:${port}`;
  const previewOrigin = `http://${SITE}.preview.localhost:${port}`;
  /** The password of the preview, for the user `preview`. A new one each time the container is made. */
  const previewPassword = randomBytes(24).toString('hex');

  /** A shell script inside the container, with `input` on its standard input. */
  const shell = (script, input = '') => docker(['exec', '-i', name, 'sh', '-c', script], { input });

  /** A Foliwake command for the site, its answer parsed. */
  function foliwake(...args) {
    try {
      return JSON.parse(docker(['exec', name, 'foliwake', ...args, '--site', SITE, '--json']));
    } catch (error) {
      if (error.stdout) return JSON.parse(error.stdout);
      throw error;
    }
  }

  const askProvider = (question) => {
    const answer = docker(['exec', name, 'node', '/readers/ask.mjs', JSON.stringify(question)]);
    return JSON.parse(answer);
  };

  /** One request to the site, as a browser at its address would send it. */
  function request(address, { method = 'GET', headers = {} } = {}) {
    const url = new URL(address, origin);
    const options = { host: '127.0.0.1', port, method, path: `${url.pathname}${url.search}` };
    return new Promise((resolve, reject) => {
      const sent = http.request({ ...options, headers: { Host: url.host, ...headers } }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const { statusCode: status, headers: given } = response;
          resolve({ status, headers: given, text: Buffer.concat(chunks).toString('utf8') });
        });
      });
      sent.on('error', reject);
      sent.end();
    });
  }

  /** All that the server printed, to either stream. */
  function logs() {
    const { stdout, stderr } = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
    return `${stdout}\n${stderr}`;
  }

  async function waitReady(starts = 1) {
    for (let waited = 0; waited < 120; waited += 1) {
      if (logs().split(READY).length > starts) return;
      await sleep(500);
    }
    throw new Error(`The server did not start:\n${logs()}`);
  }

  /** The site's folder and the configuration, written into the new volume. */
  function fillVolume() {
    const staged = mkdtempSync(path.join(os.tmpdir(), 'reader-access-demo-'));
    try {
      cpSync(path.join(HERE, 'site'), path.join(staged, 'site'), { recursive: true });
      cpSync(path.join(REPO, 'scripts/components.js'), path.join(staged, 'site/scripts/components.js'));
      writeFileSync(path.join(staged, 'foliwake.config.json'), JSON.stringify(configuration(port), null, 2));
      const files = execFileSync('tar', ['--no-xattrs', '-c', '-C', staged, '.'], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      });
      const script = `cd /data && tar -xm --no-same-permissions && mkdir -p -m 700 storage/${SITE} && cd site \
        && git init -q -b main && ${COMMIT}`;
      docker(['run', '--rm', '-i', '-v', `${volume}:/data`, '--entrypoint', 'sh', name, '-c', script], {
        input: files,
      });
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  }

  function start() {
    const settings = {
      FOLIWAKE_PUBLIC_ORIGIN: `http://localhost:${port}`,
      FOLIWAKE_OWNER_EMAIL: 'owner@example.com',
      FOLIWAKE_READERS: '/readers/provider.mjs',
      READERS__PREVIEW_TOKEN: previewPassword,
    };
    const env = Object.entries(settings).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    const mounts = ['-v', `${volume}:/data`, '-v', `${path.join(HERE, 'readers')}:/readers:ro`];
    docker(['run', '-d', '--name', name, '-p', `127.0.0.1:${port}:8080`, ...env, ...mounts, name]);
  }

  return {
    name,
    origin,
    previewOrigin,
    previewPassword,
    shell,
    foliwake,
    askProvider,
    request,
    logs,
    waitReady,
    fillVolume,
    start,
    /** The source that the running container was built from, as its image says it. */
    revision: () => docker(['container', 'inspect', '--format', `{{index .Config.Labels "${REVISION}"}}`, name]).trim(),
    exists: () => tried(['container', 'inspect', name]) !== null,
    restart: () => docker(['restart', name]),
    remove() {
      tried(['rm', '-f', name]);
      tried(['volume', 'rm', volume]);
    },
  };
}

const AUTHOR = '-c user.name=Demo -c user.email=demo@example.com';

/** Commits the site's folder. */
export const COMMIT = `git add -A && git ${AUTHOR} commit -q --allow-empty -m site`;

/** The commit of this checkout, and whether its files are as that commit has them. */
function sourceRevision() {
  const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' }).trim();
  const isChanged = git('status', '--porcelain') !== '';
  return `${git('rev-parse', 'HEAD')}${isChanged ? ' with uncommitted changes' : ''}`;
}

/**
 * Builds the standard image from this checkout as `name`, always: an image that is there already may hold other code.
 * Docker takes every step whose files did not change from its cache.
 */
export function buildImage(name) {
  console.log(`Building the standard image from this checkout as ${name} …`);
  const label = `${REVISION}=${sourceRevision()}`;
  const dockerfile = path.join(REPO, 'deploy/docker/Dockerfile');
  docker(['build', '-f', dockerfile, '--label', label, '-t', name, REPO], { stdio: 'inherit' });
}
