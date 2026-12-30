// The image registry (GHCR), as far as a release needs it. A name is given to an image by sending the very bytes of its
// manifest again: the digest cannot change, and nothing is built or uploaded.
import { createHash } from 'node:crypto';

import { send } from './http.mjs';

const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const LABEL = 'dev.foliwake.engine.';

export const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const jsonOf = ({ bytes }) => JSON.parse(bytes.toString('utf8'));

export class Registry {
  #token = null;

  /** `credentials`: `{ user, password }` to write; without them public images can be read. */
  constructor({ url = 'https://ghcr.io', name = 'foliwake/foliwake', credentials = null } = {}) {
    Object.assign(this, { url, name, credentials });
  }

  async #authorization() {
    this.#token ??= await this.#newToken();
    return { Authorization: `Bearer ${this.#token}` };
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

  /** Gives `name` to the image `digest` and reads it back. */
  async setName(name, digest) {
    const { type, bytes } = await this.#existing(digest);
    const headers = { 'Content-Type': type, ...(await this.#authorization()) };
    const url = `${this.url}/v2/${this.name}/manifests/${name}`;
    await send(url, { method: 'PUT', headers, body: bytes, good: [201] });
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
}
