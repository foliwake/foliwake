// The image registry (GHCR), as far as an image and its names need it. A name is given to an image by sending the very
// bytes of its manifest again: the digest cannot change, and nothing is built or uploaded.
import { createHash } from 'node:crypto';

import { send } from './http.mjs';

const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const LABEL = 'dev.foliwake.engine.';
/** A sign-in of the registry may end after 5 minutes, and an image can take longer to send. */
const TOKEN_MS = 4 * 60_000;
const BLOB_MS = 10 * 60_000;

export const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const jsonOf = ({ bytes }) => JSON.parse(bytes.toString('utf8'));

export class Registry {
  #token = null;

  /** `credentials`: `{ user, password }` to write; without them public images can be read. */
  constructor({ url = 'https://ghcr.io', name = 'foliwake/foliwake', credentials = null } = {}) {
    Object.assign(this, { url, name, credentials });
  }

  async #authorization() {
    const isOld = this.#token === null || Date.now() - this.#token.since > TOKEN_MS;
    if (isOld) this.#token = { since: Date.now(), text: await this.#newToken() };
    return { Authorization: `Bearer ${this.#token.text}` };
  }

  async #newToken() {
    const headers = {};
    if (this.credentials) {
      const { user, password } = this.credentials;
      headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    }
    const scope = `repository:${this.name}:${this.credentials ? 'pull,push' : 'pull'}`;
    const query = new URLSearchParams({ service: new URL(this.url).host, scope });
    const response = await send(`${this.url}/token?${query}`, { headers });
    return (await response.json()).token;
  }

  async #get(kind, reference, headers, good) {
    const url = `${this.url}/v2/${this.name}/${kind}/${reference}`;
    return send(url, { headers: { ...headers, ...(await this.#authorization()) }, good });
  }

  /** `{ digest, type, bytes }` of a name or a digest; null when it is not there. */
  async manifest(reference) {
    const response = await this.#get('manifests', reference, { Accept: MANIFESTS }, [200, 404]);
    if (response.status === 404) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = digestOf(bytes);
    if (reference.startsWith('sha256:') && digest !== reference) throw new Error(`The registry changed ${reference}.`);
    return { digest, type: response.headers.get('content-type'), bytes };
  }

  /** The digest that a name has now; null when there is no such name. */
  async digestOf(name) {
    return (await this.manifest(name))?.digest ?? null;
  }

  async #existing(digest) {
    const manifest = await this.manifest(digest);
    if (manifest === null) throw new Error(`The image ${digest} is not in the registry.`);
    return manifest;
  }

  /** Sends one file of an image, unless the registry has it. `read`: gives its bytes. */
  async addBlob(digest, read) {
    const url = `${this.url}/v2/${this.name}/blobs`;
    const headers = await this.#authorization();
    const { status } = await send(`${url}/${digest}`, { method: 'HEAD', headers, good: [200, 404] });
    if (status === 200) return;
    const begun = await send(`${url}/uploads/`, { method: 'POST', headers, good: [202] });
    const place = new URL(begun.headers.get('location'), url);
    place.searchParams.set('digest', digest);
    const type = { 'Content-Type': 'application/octet-stream' };
    const options = { method: 'PUT', headers: { ...headers, ...type }, good: [201], timeoutMs: BLOB_MS };
    await send(place, { ...options, body: read() });
  }

  /** Sends a manifest under `reference`: a name, or its own digest. */
  async addManifest(reference, { type, bytes }) {
    const headers = { 'Content-Type': type, ...(await this.#authorization()) };
    const url = `${this.url}/v2/${this.name}/manifests/${reference}`;
    await send(url, { method: 'PUT', headers, body: bytes, good: [201] });
  }

  /** Gives `name` to the image `digest` and reads it back. */
  async setName(name, digest) {
    await this.addManifest(name, await this.#existing(digest));
    const found = await this.digestOf(name);
    if (found !== digest) throw new Error(`The name :${name} leads to ${found} after it was given to ${digest}.`);
  }

  async #engineLabels(digest) {
    const { config } = jsonOf(await this.#existing(digest));
    const blob = await this.#get('blobs', config.digest, {}, [200]);
    const labels = (await blob.json()).config?.Labels ?? {};
    const engine = Object.entries(labels).filter(([name]) => name.startsWith(LABEL));
    return Object.fromEntries(engine.map(([name, value]) => [name.slice(LABEL.length), value]));
  }

  /** Platform → what its labels say of the engine, for an image of several platforms. */
  async platforms(digest) {
    const { manifests = [] } = jsonOf(await this.#existing(digest));
    // Build records lie beside the platforms, as `unknown/unknown`.
    const images = manifests.filter(({ platform }) => platform?.os !== 'unknown');
    const entries = images.map(async ({ platform, digest: image }) => {
      return [`${platform.os}/${platform.architecture}`, await this.#engineLabels(image)];
    });
    return Object.fromEntries(await Promise.all(entries));
  }

  /** `{ digest, position }` of the release that a moving name leads to; null: no such name. Position 0: no release. */
  async releaseAt(name) {
    const digest = await this.digestOf(name);
    if (digest === null) return null;
    const [labels = {}] = Object.values(await this.platforms(digest));
    return { digest, position: labels.kind === 'release' ? Number(labels.position) || 0 : 0 };
  }
}
