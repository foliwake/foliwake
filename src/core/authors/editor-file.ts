// Read only the live reference, its records and the requested editor file. No source or host fetches.
import { posix } from 'node:path';
import type { z } from 'zod';
import { CODE_CONTENT_TYPES, isCodeReleaseId } from '../../publish/code.js';
import {
  codeFileKey,
  codeReleaseId,
  codeReleaseKey,
  optionalPropertyOf,
  refKey,
  siteReleaseKey,
  trustRecord,
} from '../../publish/records.js';
import { digestBytes } from '../../shared/canonical.js';
import { openStore } from '../../store/index.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import type { CoreRuntime } from '../runtime.js';
import { credentialedSite } from '../sites/settings.js';
import type { editorFileInput } from './schemas.js';

const MAX_EDITOR_FILE_BYTES = 2 * 1024 * 1024;

async function readJson(store: Store, key: string): Promise<unknown> {
  const object = await store.get(key);
  return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
}

async function currentCode(store: Store) {
  const ref = await readJson(store, refKey('live'));
  const siteRelease = optionalPropertyOf(ref, 'site_release');
  const record =
    typeof siteRelease === 'string' && /^sr_[0-9a-f]{32}$/.test(siteRelease)
      ? await readJson(store, siteReleaseKey(siteRelease as `sr_${string}`))
      : null;
  const code = optionalPropertyOf(record, 'code_release');
  if (!isCodeReleaseId(code)) {
    throw refusal('EDITOR_NO_LIVE_CODE', 'not_found', 'This site has no live code release.');
  }
  return code;
}

function missingFile() {
  return refusal('EDITOR_FILE_MISSING', 'not_found', 'This editor file is not in the live code release.');
}

export async function readEditorFile(runtime: CoreRuntime, input: z.output<typeof editorFileInput>) {
  const config = await credentialedSite(runtime, input.site);
  const store = openStore(config.store);
  const release = await currentCode(store);
  const raw = await readJson(store, codeReleaseKey(release));
  if (raw === null || codeReleaseId(raw) !== release) {
    throw refusal('EDITOR_CODE_INVALID', 'internal', 'The live code release record is missing or damaged.');
  }
  const record = trustRecord('code-release', raw);
  const file = `editor/${input.path}`;
  if (!Object.hasOwn(record.files, file)) throw missingFile();
  const object = await store.get(codeFileKey(release, file));
  if (object.status !== 'ok') throw missingFile();
  if (object.body.length > MAX_EDITOR_FILE_BYTES) {
    throw refusal('EDITOR_FILE_TOO_LARGE', 'refused', 'Editor files may not exceed 2 MiB.');
  }
  if (digestBytes(object.body) !== record.files[file]) {
    throw refusal('EDITOR_FILE_INVALID', 'internal', 'The editor file does not match its live code release.');
  }
  return {
    release,
    path: input.path,
    mediaType: CODE_CONTENT_TYPES[posix.extname(input.path)]!,
    bytes: object.body.toString('base64'),
  };
}
