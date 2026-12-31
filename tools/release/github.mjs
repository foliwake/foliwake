// GitHub, as far as a release needs it: tags, releases, attestations, and the environment that asks a person.
import { send } from './http.mjs';

const TAG = /^refs\/tags\/v(.+)$/;

/** The tag's text. It names the run, so that no other one takes the tag for its own. */
export const tagMessage = (number, digest, run) =>
  `Foliwake engine ${number}\n\nImage: ghcr.io/foliwake/foliwake@${digest}\nRun: ${run}\n`;

const ASSET = 'releases.json';

export class GitHub {
  constructor({ url = 'https://api.github.com', repository = 'foliwake/foliwake', token }) {
    this.url = `${url}/repos/${repository}`;
    this.headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (token) this.headers.Authorization = `Bearer ${token}`;
  }

  async #ask(path, { method, body, good, accept } = {}) {
    const headers = { ...this.headers, ...(accept ? { Accept: accept } : {}) };
    const text = body === undefined ? undefined : JSON.stringify(body);
    return send(`${this.url}${path}`, { method, headers, body: text, good });
  }

  /** The answer; null for a 404 that the caller named as good. */
  async #json(path, options) {
    const response = await this.#ask(path, options);
    return response.status === 404 ? null : response.json();
  }

  async #all(path) {
    const found = [];
    for (let page = 1; ; page++) {
      const items = await this.#json(`${path}?per_page=100&page=${page}`);
      found.push(...items);
      if (items.length < 100) return found;
    }
  }

  /** `{ number, commit, message }` of every tag `v…`. A tag without a text of its own has the message null. */
  async tags() {
    const refs = await this.#all('/git/matching-refs/tags/v');
    return Promise.all(refs.map(({ ref, object }) => this.#tag(TAG.exec(ref)[1], object)));
  }

  async #tag(number, { type, sha }) {
    if (type !== 'tag') return { number, commit: sha, message: null };
    const { object, message } = await this.#json(`/git/tags/${sha}`);
    return { number, commit: object.sha, message };
  }

  /** Makes the tag. False when one of this name came first. */
  async createTag(number, commit, message) {
    const body = { tag: `v${number}`, message, object: commit, type: 'commit' };
    const { sha } = await this.#json('/git/tags', { method: 'POST', body, good: [201] });
    const ref = { ref: `refs/tags/v${number}`, sha };
    const response = await this.#ask('/git/refs', { method: 'POST', body: ref, good: [201, 422] });
    return response.status === 201;
  }

  /** Every release. Drafts are among them only for a token that may write. */
  releases() {
    return this.#all('/releases');
  }

  /** The tag of the release whose files `releases/latest/download/…` gives. */
  async latestTag() {
    return (await this.#json('/releases/latest', { good: [200, 404] }))?.tag_name ?? null;
  }

  createDraft(number, notes) {
    const body = { tag_name: `v${number}`, name: `Foliwake engine ${number}`, body: notes, draft: true };
    return this.#json('/releases', { method: 'POST', body, good: [201] });
  }

  updateRelease(id, change) {
    return this.#json(`/releases/${id}`, { method: 'PATCH', body: change });
  }

  /** The text of the release's `releases.json`; null when it has none, or one whose upload broke off. */
  async feedOf({ assets }) {
    const asset = assets.find(({ name, state }) => name === ASSET && state === 'uploaded');
    if (!asset) return null;
    const response = await this.#ask(`/releases/assets/${asset.id}`, { accept: 'application/octet-stream' });
    return response.text();
  }

  /** Puts the file into a draft, in place of an earlier one. */
  async setFeed({ assets, upload_url: uploads }, text) {
    const earlier = assets.find(({ name }) => name === ASSET);
    if (earlier) await this.#ask(`/releases/assets/${earlier.id}`, { method: 'DELETE', good: [204] });
    const url = `${uploads.replace(/\{.*$/, '')}?name=${ASSET}`;
    const headers = { ...this.headers, 'Content-Type': 'application/json' };
    await send(url, { method: 'POST', headers, body: text, good: [201] });
  }

  async isAttested(digest) {
    const found = await this.#json(`/attestations/${digest}`, { good: [200, 404] });
    return (found?.attestations ?? []).length > 0;
  }

  /** Whether a job of this environment waits for a person. */
  async asksAPerson(environment) {
    const found = await this.#json(`/environments/${environment}`, { good: [200, 404] });
    const rules = found?.protection_rules ?? [];
    return rules.some(({ type, reviewers = [] }) => type === 'required_reviewers' && reviewers.length > 0);
  }

  /** The commit that a branch has now. */
  async tipOf(branch) {
    return (await this.#json(`/git/ref/heads/${branch}`)).object.sha;
  }

  /** A file as a branch has it now; null when it has none. */
  async fileOn(branch, file) {
    const accept = 'application/vnd.github.raw+json';
    const response = await this.#ask(`/contents/${file}?ref=${branch}`, { accept, good: [200, 404] });
    return response.status === 404 ? null : response.text();
  }
}
