// The compilation policy of the pages an operation prepared (compilation-policy.ts). It is pinned when they are
// compiled. An operation that an earlier engine left unfinished has none: its policy is then that of the code which
// compiled its pages, the code ID it recorded, else the code of the live release it started from. Code releases never
// change, so the answer is the same at any time. Only code that cannot be read refuses the operation.
import type { CompilationPolicy } from './compilation-policy.js';
import type { PublishIntent } from './db.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import { type CodeReleaseId, siteReleaseKey } from './records.js';
import type { PublisherSteps } from './step-types.js';

export function operationPolicy(
  { readRecord }: Pick<PublisherCore, 'readRecord'>,
  { policyOf }: Pick<PublisherSteps, 'policyOf'>,
) {
  async function compilationCode(intent: PublishIntent): Promise<CodeReleaseId> {
    if (intent.compilation_code_release) return intent.compilation_code_release;
    const start = intent.channel === 'preview' ? intent.live_base : intent.base;
    const release = required(start?.site_release, 'the live release it started from', intent);
    return (await readRecord('site-release', siteReleaseKey(release))).code_release;
  }

  /** The policy, pinned on the operation from now on. Ask before a rebase replaces the release it started from. */
  return async function policyOfOperation(intent: PublishIntent): Promise<CompilationPolicy> {
    intent.compilation_policy ??= await policyOf(await compilationCode(intent));
    return intent.compilation_policy;
  };
}
