// A GitHub and an image registry in this process, as far as a release uses them, and a run of the workflow against
// them. Nothing leaves this computer. Any write can be made to fail, before it takes effect or after.
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';

import { check, imageStep, releaseStep } from '../../tools/release.mjs';
import { GitHub } from '../../tools/release/github.mjs';
import { Registry } from '../../tools/release/registry.mjs';

const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
export const commitOf = (position) => `${position}`.padStart(40, '0');
const INDEX = 'application/vnd.oci.image.index.v1+json';
const IMAGE = 'application/vnd.oci.image.manifest.v1+json';

/** What GitHub and the registry hold. */
export class Services {
  tags = new Map(); // number → sha of its tag object, or a commit
  objects = new Map(); // sha → tag object
  releases = [];
  attested = new Set();
  reviewers = [{ type: 'User' }];
  main = { commits: [], changelog: '' };
  manifests = new Map(); // digest → { type, bytes }
  blobs = new Map();
  names = new Map(); // name → digest
  /** Every write that took effect, as `METHOD path`. */
  writes = [];
  /** `{ at, mode }`: which write fails from now on, and whether it takes effect first (`after`). */
  fault = null;
  /** Called before each write, once: what another run does meanwhile. */
  meanwhile = null;
  #server;
  #count = 0;

  async start() {
    this.#server = http.createServer((req, res) => void this.#serve(req, res));
    await new Promise((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${this.#server.address().port}`;
  }

  stop() {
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
    const isWrite = req.method !== 'GET';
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

  #registry({ req, method, path, body }) {
    const [, kind, reference] = /^\/v2\/foliwake\/foliwake\/(manifests|blobs)\/(.+)$/.exec(path);
    if (kind === 'blobs') return [200, this.blobs.get(reference), 'application/octet-stream'];
    if (method === 'PUT') {
      if (req.headers.authorization !== 'Bearer push') return [403, { errors: ['denied'] }];
      this.manifests.set(sha256(body), { type: req.headers['content-type'], bytes: body });
      this.names.set(reference, sha256(body));
      return [201];
    }
    const found = this.manifests.get(this.names.get(reference) ?? reference);
    return found ? [200, found.bytes, found.type] : [404, { errors: ['unknown'] }];
  }

  #addManifest(type, value) {
    const bytes = Buffer.from(JSON.stringify(value));
    this.manifests.set(sha256(bytes), { type, bytes });
    return { mediaType: type, digest: sha256(bytes), size: bytes.length };
  }

  /** Puts an image without a name into the registry, different at each call; its digest. */
  build(labels, architectures = ['amd64', 'arm64']) {
    const engine = Object.entries(labels).map(([name, value]) => [`dev.foliwake.engine.${name}`, `${value}`]);
    const manifests = architectures.map((architecture) => {
      const config = Buffer.from(
        JSON.stringify({ architecture, id: randomUUID(), config: { Labels: Object.fromEntries(engine) } }),
      );
      this.blobs.set(sha256(config), config);
      const image = this.#addManifest(IMAGE, { schemaVersion: 2, config: { digest: sha256(config) } });
      return { ...image, platform: { os: 'linux', architecture } };
    });
    const record = this.#addManifest(IMAGE, { schemaVersion: 2, record: randomUUID() });
    const parts = [...manifests, { ...record, platform: { os: 'unknown', architecture: 'unknown' } }];
    return this.#addManifest(INDEX, { schemaVersion: 2, manifests: parts }).digest;
  }

  // ---- GitHub

  #github({ req, method, path, query, body }) {
    const route = `${method} ${path.replace('/repos/foliwake/foliwake', '')}`;
    const mayWrite = req.headers.authorization === 'Bearer writer';
    if (method !== 'GET' && !mayWrite) return [403, { message: 'Resource not accessible' }];
    const input =
      method === 'POST' && route.includes('/upload') ? body.toString() : body.length ? JSON.parse(body) : null;
    if (Number(query.get('page') ?? 1) > 1) return [200, []];
    return this.#tagRoutes(route, input) ?? this.#releaseRoutes(route, input, mayWrite) ?? this.#otherRoutes(route);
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
    if (isUpload) release.assets.push({ id: randomUUID(), name: 'releases.json', text: input });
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

  #otherRoutes(route) {
    if (route === 'GET /environments/engine-release') {
      if (this.reviewers === null) return [404];
      const rules = this.reviewers.length > 0 ? [{ type: 'required_reviewers', reviewers: this.reviewers }] : [];
      return [200, { protection_rules: [{ type: 'branch_policy' }, ...rules] }];
    }
    if (route === 'GET /contents/CHANGELOG.md') return [200, this.main.changelog, 'text/plain'];
    if (route === 'GET /git/ref/heads/main') return [200, { object: { sha: this.main.commits.at(-1) } }];
    if (route.startsWith('GET /attestations/')) {
      return this.attested.has(route.replace('GET /attestations/', '')) ? [200, { attestations: [{}] }] : [404];
    }
    return [404, { message: `The test has no route ${route}` }];
  }
}

/** A run of the workflow at one commit. It keeps what its jobs gave, as "Re-run failed jobs" does. */
export class Run {
  outputs = {};
  digest = null;
  builds = 0;
  lines = [];
  summary = '';

  constructor(services, commit, changelog) {
    Object.assign(this, { services, commit, changelog });
  }

  /** `job`: with the rights of the publishing job. */
  world(isPublishing = true) {
    const { url } = this.services;
    const credentials = isPublishing ? { user: 'actor', password: 'writer' } : null;
    return {
      github: new GitHub({ url, token: isPublishing ? 'writer' : 'reader' }),
      registry: new Registry({ url, credentials }),
      checkout: () => ({ commit: this.commit, history: [...this.services.main.commits], changelog: this.changelog }),
      log: (line) => this.lines.push(line),
      output: (values) => Object.assign(this.outputs, values),
      summary: (text) => (this.summary += text),
    };
  }

  async check() {
    this.outputs = {};
    await check(this.world(false));
    return this.outputs.number ?? null;
  }

  /** The candidate job: the image that this commit makes. */
  build() {
    this.builds++;
    const position = this.services.main.commits.indexOf(this.commit) + 1;
    const { number: release, commit } = this.outputs;
    this.digest = this.services.build({ kind: 'release', commit, position, release, 'release-position': position });
  }

  async publish() {
    const digest = this.outputs.digest || this.digest;
    await imageStep(this.world(), digest);
    if (this.outputs.attested === 'false') this.services.attested.add(digest);
    await releaseStep(this.world(), digest);
  }

  /** The whole run, from the start: every job again. */
  async all() {
    if ((await this.check()) === null) return;
    if (this.outputs.digest === '') this.build();
    await this.publish();
  }
}
