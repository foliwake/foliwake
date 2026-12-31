// The code an author's view is compiled with: the site's live code release, read from its store (the live
// ref, and once per site release its record; the code release itself is verified once per process and kept,
// releases being immutable: src/publish/code-artifact.ts). Read-only: nothing is written to the store.
import type { BlockPack } from '../../content/pack.js';
import type { PageReferences } from '../../content/reference-resolve.js';
import { readCodeReferences } from '../../publish/compilation-code.js';
import { type CodeArtifact, isCodeReleaseId, verifyCodeArtifact } from '../../publish/code.js';
import { optionalPropertyOf, refKey, siteReleaseKey } from '../../publish/records.js';
import { openStore } from '../../store/index.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import type { CredentialedSite } from '../../sites/config.js';

/** What a view page is compiled and shown with. */
export interface ViewCode {
  id: string;
  artifact: CodeArtifact;
  pack: BlockPack | null;
  references: PageReferences;
}

/** References of a code release, read once per process (immutable, like the release). */
const referencesOf = new Map<string, Promise<PageReferences>>();
const MAX_REFERENCES = 32;
/** The code release of a site release (immutable records): the live ref is the one read a view always makes. */
const codeOfRelease = new Map<string, string>();

/** A JSON record of the store, or null when it is not there. */
async function readJson(store: Pick<Store, 'get'>, key: string): Promise<unknown> {
  const got = await store.get(key);
  return got.status === 'ok' ? JSON.parse(got.body.toString('utf8')) : null;
}

/** The code release of the site's live release; refused when the site has none yet. */
async function liveCodeRelease(store: Pick<Store, 'get'>): Promise<string> {
  const ref = await readJson(store, refKey('live'));
  const release = optionalPropertyOf(ref, 'site_release');
  const known = typeof release === 'string' ? codeOfRelease.get(release) : undefined;
  if (known !== undefined) return known;
  const record =
    typeof release === 'string' && release.startsWith('sr_')
      ? await readJson(store, siteReleaseKey(release as `sr_${string}`))
      : null;
  const code = optionalPropertyOf(record, 'code_release');
  if (!isCodeReleaseId(code)) {
    throw refusal(
      'VIEW_NO_LIVE_CODE',
      'refused',
      'This site has no live code yet, so a document cannot be shown as a page. Publish the site once first.',
    );
  }
  codeOfRelease.set(release as string, code);
  if (codeOfRelease.size > MAX_REFERENCES * 8) codeOfRelease.delete(codeOfRelease.keys().next().value as string);
  return code;
}

/** The live code of the site, verified, with its reference tables. */
export async function readViewCode(config: Pick<CredentialedSite, 'store'>): Promise<ViewCode> {
  const store = openStore(config.store);
  const id = await liveCodeRelease(store);
  const artifact = await verifyCodeArtifact(store, id as CodeArtifact['id']);
  let references = referencesOf.get(id);
  if (!references) {
    references = readCodeReferences(store, artifact.id, artifact.record);
    references.catch(() => referencesOf.delete(id));
    referencesOf.set(id, references);
    if (referencesOf.size > MAX_REFERENCES) referencesOf.delete(referencesOf.keys().next().value as string);
  }
  return { id, artifact, pack: artifact.blocks, references: await references };
}
