// Which image a server of `foliwake docker` follows, from the settings of its instance.
import { type Env, setting } from '@foliwake/release-formats/brand';

const IMAGE = 'ghcr.io/foliwake/foliwake';
const REFERENCE = /^([a-z0-9./:_-]+?)(?::([\w][\w.-]{0,127}))?(?:@(sha256:[0-9a-f]{64}))?$/;
/** The form of an instance name, as `foliwake docker` checks it. */
const INSTANCE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * `latest`: the newest release. `line`: the newest patch of `0.1`. `main`: development. `pinned`: one exact image.
 * `unknown`: an own image, or a server that `foliwake docker` does not manage; nothing can be advised.
 */
export type Followed =
  | { kind: 'latest'; instance: string }
  | { kind: 'line'; instance: string; line: string }
  | { kind: 'main' }
  | { kind: 'pinned'; to: string }
  | { kind: 'unknown' };

function followedBy(tag: string, instance: string): Followed {
  if (tag === 'latest') return { kind: 'latest', instance };
  if (tag === 'main') return { kind: 'main' };
  if (/^\d+\.\d+$/.test(tag)) return { kind: 'line', instance, line: tag };
  if (/^\d+\.\d+\.\d+/.test(tag) || tag.startsWith('sha-')) return { kind: 'pinned', to: tag };
  return { kind: 'unknown' };
}

export function followedImage(env: Env): Followed {
  const instance = setting('INSTANCE', env) ?? '';
  const [, name, tag = 'latest', digest] = REFERENCE.exec(setting('IMAGE', env) ?? '') ?? [];
  if (!INSTANCE.test(instance) || name !== IMAGE) return { kind: 'unknown' };
  if (digest) return { kind: 'pinned', to: digest.slice(0, 'sha256:'.length + 12) };
  return followedBy(tag, instance);
}
