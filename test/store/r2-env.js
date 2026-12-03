// Cloudflare R2 test profile. Credentials come from a git-ignored .env
// (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET), never
// from tracked files. Every run works under its own prefix and removes it.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AwsClient } from 'aws4fetch';

import { createS3Store } from '../../dist/store/index.js';
import { createPrefixedStore } from '../../dist/store/prefixed.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function loadR2Env() {
  const file = process.env.FOLIWAKE_R2_ENV_FILE ?? path.join(ROOT, '.env');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { missing: `no R2 credentials (${file} not found)` };
  }
  const env = {};
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
  const required = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'];
  const absent = required.filter((name) => !env[name]);
  if (absent.length) return { missing: `R2 credentials incomplete: ${absent.join(', ')}` };
  return {
    config: {
      endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      bucket: env.R2_BUCKET,
      region: 'auto',
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      timeoutMs: 20000,
    },
  };
}

// A fresh run prefix inside the test bucket, plus cleanup of exactly that prefix.
export function r2Run(config, { fetch: fetchImpl } = {}) {
  const prefix = `foliwake-runs/${new Date().toISOString().slice(0, 10)}-${randomBytes(6).toString('hex')}/`;
  const base = createS3Store({ ...config, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  const store = createPrefixedStore(base, prefix);
  const client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: 'auto', retries: 0 });
  const bucketUrl = `${config.endpoint}/${config.bucket}`;
  async function cleanup() {
    if (!prefix.startsWith('foliwake-runs/')) throw new Error('refusing to clean outside foliwake-runs/');
    let deleted = 0;
    for (let page = 0; page < 1000; page++) {
      const url = new URL(bucketUrl);
      url.searchParams.set('list-type', '2');
      url.searchParams.set('prefix', prefix);
      const xml = await (await client.fetch(url.toString())).text();
      const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
      if (keys.length === 0) break;
      for (const key of keys) {
        if (!key.startsWith(prefix)) throw new Error(`listing returned a key outside the run prefix: ${key}`);
        await (await client.fetch(`${bucketUrl}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' })).arrayBuffer();
        deleted += 1;
      }
    }
    return deleted;
  }
  return { prefix, base, store, cleanup };
}
