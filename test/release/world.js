// A GitHub and an image registry in this process, as far as a release uses them, and a run of the workflow against
// them. Nothing leaves this computer. Any write can be made to fail, before it takes effect or after.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { check, imageStep, releaseStep, sendStep } from '../../tools/release.mjs';
import { GitHub } from '../../tools/release/github.mjs';
import { BEFORE_THE_FIRST_RELEASE } from '../../tools/release/old-engine.mjs';
import { Registry } from '../../tools/release/registry.mjs';
import { makeImage, sha256, writeImage } from './image.js';

/** The commits of main in these tests. The first one is the engine that the first release is tested with. */
export const commitOf = (position) => (position === 1 ? BEFORE_THE_FIRST_RELEASE : `${position}`.padStart(40, '0'));

/** What GitHub and the registry hold. */
export class Services {
  tags = new Map(); // number → sha of its tag object, or a commit
  objects = new Map(); // sha → tag object
  releases = [];
  attested = new Set();
  reviewers = [{ type: 'User' }];
  main = { commits: [], changelog: '' };
  manifests = new Map(); // digest → { type, bytes }
  blobs = new Map(); // digest → { bytes }
  names = new Map(); // name → digest
  /** Every write that took effect, as `METHOD path`. */
  writes = [];
  /** `{ at, mode }`: which write fails from now on, and whether it takes effect first (`after`). */
  fault = null;
  /** Called before each write, once: what another run does meanwhile. */
  meanwhile = null;
  folder = mkdtempSync(path.join(os.tmpdir(), 'foliwake-release-'));
  #server;
  #count = 0;

  async start() {
    this.#server = http.createServer((req, res) => void this.#serve(req, res));
    await new Promise((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${this.#server.address().port}`;
  }

  stop() {
    rmSync(this.folder, { recursive: true, force: true });
    this.#server.closeAllConnections();
    return new Promise((resolve) => this.#server.close(resolve));
  }

  failAt(at, mode) {
    this.#count = 0;
    this.fault = at === null ? null : { at, mode };
  }

  async #serve(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, this.url);
    const request = {
      req,
      method: req.method,
      path: url.pathname,
      query: url.searchParams,
      body: Buffer.concat(chunks),
    };
    const isWrite = !['GET', 'HEAD'].includes(req.method);
    if (isWrite) {
      const other = this.meanwhile;
      this.meanwhile = null;
      other?.(request);
    }
    const isFault = isWrite && this.fault !== null && ++this.#count === this.fault.at;
    if (isFault && this.fault.mode === 'before') return void res.writeHead(500).end('the service is down');
    const [status, value, type] = this.#answer(request);
    if (isWrite && status < 300) this.writes.push(`${request.method} ${request.path}`);
    if (isFault) return void res.destroy();
    const text = Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value ?? {});
    if (status === 202) res.setHeader('location', value.location);
    res.writeHead(status, { 'content-type': type ?? 'application/json' });
    return void res.end(status === 204 ? undefined : text);
  }

  #answer(request) {
    if (request.path === '/token') return this.#token(request);
    if (request.path.startsWith('/v2/')) return this.#registry(request);
    return this.#github(request);
  }

  // ---- the registry

  #token({ req, query }) {
    const canPush = query.get('scope').endsWith(':pull,push') && (req.headers.authorization ?? '').startsWith('Basic ');
    return [200, { token: canPush ? 'push' : 'pull' }];
  }

  #registry({ req, method, path: at, query, body }) {
    const [, kind, reference] = /^\/v2\/foliwake\/foliwake\/(manifests|blobs)\/(.+)$/.exec(at);
    const isRead = ['GET', 'HEAD'].includes(method);
    if (!isRead && req.headers.authorization !== 'Bearer push') return [403, { errors: ['denied'] }];
    if (kind === 'blobs') return this.#blob({ method, reference, query, body });
    if (method === 'PUT') return this.#addManifest(reference, { type: req.headers['content-type'], bytes: body });
    const found = this.manifests.get(this.names.get(reference) ?? reference);
    return found ? [200, found.bytes, found.type] : [404, { errors: ['unknown'] }];
  }

  #blob({ method, reference, query, body }) {
    if (method === 'POST') return [202, { location: `/v2/foliwake/foliwake/blobs/uploads/${randomUUID()}?state=1` }];
    if (method === 'PUT') {
      if (query.get('state') !== '1' || query.get('digest') !== sha256(body)) return [400, { errors: ['digest'] }];
      this.blobs.set(sha256(body), { bytes: body });
      return [201];
    }
    const found = this.blobs.get(reference);
    return found ? [200, found.bytes, 'application/octet-stream'] : [404, { errors: ['unknown'] }];
  }

  /** As a registry does: refused while something that the manifest names is not there. */
  #addManifest(reference, manifest) {
    const { config, layers = [], manifests = [] } = JSON.parse(manifest.bytes.toString());
    const files = config ? [config, ...layers] : [];
    const isWhole = files.every((file) => this.blobs.has(file.digest));
    if (!isWhole || !manifests.every((each) => this.manifests.has(each.digest))) return [400, { errors: ['missing'] }];
    const digest = sha256(manifest.bytes);
    if (reference.startsWith('sha256:') && reference !== digest) return [400, { errors: ['digest'] }];
    this.manifests.set(digest, manifest);
    if (reference !== digest) this.names.set(reference, digest);
    return [201];
  }

  /** Puts an image without a name into the registry, different at each call; its digest. */
  hold(labels, architectures) {
    const { digest, manifests, blobs } = makeImage(labels, architectures);
    for (const [each, manifest] of manifests) this.manifests.set(each, manifest);
    for (const [each, blob] of blobs) this.blobs.set(each, blob);
    return digest;
  }

  // ---- GitHub

  #github({ req, method, path: at, query, body }) {
    const route = `${method} ${at.replace('/repos/foliwake/foliwake', '')}`;
    const mayWrite = req.headers.authorization === 'Bearer writer';
    if (method !== 'GET' && !mayWrite) return [403, { message: 'Resource not accessible' }];
    const input =
      method === 'POST' && route.includes('/upload') ? body.toString() : body.length ? JSON.parse(body) : null;
    if (Number(query.get('page') ?? 1) > 1) return [200, []];
    return (
      this.#tagRoutes(route, input) ?? this.#releaseRoutes(route, input, mayWrite) ?? this.#otherRoutes(route, input)
    );
  }

  #tagRoutes(route, input) {
    if (route === 'GET /git/matching-refs/tags/v') {
      return [200, [...this.tags].map(([number, sha]) => this.#ref(number, sha))];
    }
    if (route === 'POST /git/tags') {
      const sha = randomUUID();
      this.objects.set(sha, { message: input.message, object: { type: 'commit', sha: input.object } });
      return [201, { sha }];
    }
    if (route === 'POST /git/refs') {
      const number = input.ref.replace('refs/tags/v', '');
      if (this.tags.has(number)) return [422, { message: 'Reference already exists' }];
      this.tags.set(number, input.sha);
      return [201];
    }
    const object = this.objects.get(route.replace('GET /git/tags/', ''));
    return object ? [200, object] : null;
  }

  #ref(number, sha) {
    return { ref: `refs/tags/v${number}`, object: { sha, type: this.objects.has(sha) ? 'tag' : 'commit' } };
  }

  #releaseRoutes(route, input, mayWrite) {
    if (route === 'GET /releases') return [200, this.releases.filter(({ draft }) => mayWrite || !draft)];
    if (route === 'GET /releases/latest') {
      const latest = this.releases.find(({ isLatest }) => isLatest);
      return latest ? [200, latest] : [404];
    }
    if (route === 'POST /releases') return [201, this.#addRelease(input)];
    const [, method, assetId] = /^(GET|DELETE) \/releases\/assets\/(.+)$/.exec(route) ?? [];
    if (assetId) return this.#assetRoute(method, assetId);
    const [, id, isUpload] = /^(?:PATCH|POST) \/releases\/([^/]+)(\/upload)?$/.exec(route) ?? [];
    if (!id) return null;
    const release = this.releases.find((each) => each.id === id);
    if (isUpload) release.assets.push({ id: randomUUID(), name: 'releases.json', state: 'uploaded', text: input });
    else this.#updateRelease(release, input);
    return [isUpload ? 201 : 200, release];
  }

  #addRelease(input) {
    const id = randomUUID();
    const upload_url = `${this.url}/repos/foliwake/foliwake/releases/${id}/upload{?name,label}`;
    const release = { id, ...input, assets: [], upload_url };
    this.releases.unshift(release);
    return release;
  }

  #updateRelease(release, { make_latest: latest, ...change }) {
    Object.assign(release, change);
    if (latest === 'true') for (const each of this.releases) each.isLatest = each === release;
  }

  #assetRoute(method, id) {
    const release = this.releases.find(({ assets }) => assets.some((asset) => asset.id === id));
    if (method === 'GET') return [200, release.assets.find((asset) => asset.id === id).text];
    release.assets = release.assets.filter((asset) => asset.id !== id);
    return [204];
  }

  #otherRoutes(route, input) {
    if (route === 'GET /environments/engine-release') {
      if (this.reviewers === null) return [404];
      const rules = this.reviewers.length > 0 ? [{ type: 'required_reviewers', reviewers: this.reviewers }] : [];
      return [200, { protection_rules: [{ type: 'branch_policy' }, ...rules] }];
    }
    if (route === 'GET /contents/CHANGELOG.md') return [200, this.main.changelog, 'text/plain'];
    if (route === 'GET /git/ref/heads/main') return [200, { object: { sha: this.main.commits.at(-1) } }];
    if (route === 'POST /attestations') {
      this.attested.add(input.digest);
      return [201];
    }
    return [404, { message: `The test has no route ${route}` }];
  }
}

const ORDER = ['check', 'build', 'candidate', 'publish'];
let runs = 0;

/**
 * A run of the workflow at one commit: check → build → candidate → publish. It keeps what each job that succeeded
 * handed on, as GitHub does for "Re-run failed jobs".
 */
export class Run {
  handedOn = {};
  builds = 0;
  lines = [];
  summary = '';

  constructor(services, commit, changelog) {
    Object.assign(this, { services, commit, changelog });
    this.address = `https://github.com/foliwake/foliwake/actions/runs/${++runs}`;
  }

  /** `output`: where the job's outputs go. `mayWrite`: whether the job has the rights to. */
  world({ output = {}, mayWrite = true } = {}) {
    const { url } = this.services;
    return {
      github: new GitHub({ url, token: mayWrite ? 'writer' : 'reader' }),
      registry: new Registry({ url, credentials: mayWrite ? { user: 'actor', password: 'writer' } : null }),
      checkout: () => ({ commit: this.commit, history: [...this.services.main.commits], changelog: this.changelog }),
      run: this.address,
      log: (line) => this.lines.push(line),
      output: (values) => Object.assign(output, values),
      summary: (text) => (this.summary += text),
    };
  }

  /** What the jobs that write get from the ones before them. */
  approved() {
    return { release: JSON.parse(this.handedOn.check.release), digest: this.handedOn.build.digest };
  }

  jobs = {
    check: (output) => check(this.world({ output, mayWrite: false })),

    build: (output) => {
      this.builds++;
      const { number: release, commit, position } = JSON.parse(this.handedOn.check.release);
      const image = makeImage({ kind: 'release', commit, position, release, 'release-position': position });
      output.digest = image.digest;
      output.folder = writeImage(this.services.folder, image);
    },

    candidate: () => sendStep(this.world(), this.approved(), this.handedOn.build.folder),

    publish: async () => {
      const approved = this.approved();
      await imageStep(this.world(), approved);
      await this.#attest(approved);
      await releaseStep(this.world(), approved);
    },
  };

  /** What `actions/attest` does. */
  async #attest({ digest }) {
    const headers = { authorization: 'Bearer writer' };
    const url = `${this.services.url}/repos/foliwake/foliwake/attestations`;
    const { ok } = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ digest }) });
    if (!ok) throw new Error('The attestation failed.');
  }

  /** Runs one job; what it hands on is kept only when it succeeds. */
  async job(name) {
    delete this.handedOn[name];
    const output = {};
    await this.jobs[name](output);
    this.handedOn[name] = output;
  }

  /** "Re-run failed jobs", or the first attempt: the jobs that have not succeeded yet. */
  async goOn() {
    for (const name of ORDER.filter((each) => !(each in this.handedOn))) {
      if (name !== 'check' && !this.handedOn.check.number) return;
      await this.job(name);
    }
  }

  /** "Re-run all jobs": nothing is kept. */
  async all() {
    this.handedOn = {};
    await this.goOn();
  }
}
