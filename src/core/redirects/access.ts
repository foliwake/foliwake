import { setImmediate } from 'node:timers/promises';
import { type AccessConfig, isOpenPath } from '@foliwake/release-formats/access';
import { globMatches } from '@foliwake/release-formats/query';
import { parts } from '@foliwake/release-formats/redirects';
import type { StoredRule } from '@foliwake/release-formats/redirect-object';
import type { CodeFacts } from '../../operations/release-diff/code-facts.js';

// A microtask does not give timers or other requests a turn. Check elapsed time too, since the
// cost of one match depends on both the number of rules and the depth of the path.
export function timeSlice() {
  let deadline = performance.now() + 6;
  let remaining = 128;
  return async () => {
    if (--remaining && performance.now() < deadline) return;
    await setImmediate();
    deadline = performance.now() + 6;
    remaining = 128;
  };
}

type Pause = ReturnType<typeof timeSlice>;

// On a deep path even one decision may need several turns.
async function allows(config: AccessConfig, path: string, pause: Pause) {
  if (path.length <= 128) return isOpenPath(config, path);
  async function matches(globs: AccessConfig['allow']) {
    for (const glob of globs) {
      await pause();
      if (globMatches(glob, path)) return true;
    }
    return false;
  }
  return (await matches(config.allow)) && !(await matches(config.deny));
}

// The same path can be a request, a slash alias and the end of thousands of redirects.
// Share decisions only for this request and this exact set of release policies.
export function visibility(facts: CodeFacts[]) {
  const policies = new Map<string, AccessConfig>();
  for (const { access } of facts) {
    if (access) policies.set(access.digest, access.config);
  }
  const decisions = new Map<string, Promise<boolean>>();
  const pause = timeSlice();

  async function check(path: string) {
    for (const config of policies.values()) {
      await pause();
      if (!(await allows(config, path, pause))) return false;
    }
    return true;
  }

  function open(path: string) {
    let known = decisions.get(path);
    if (!known) {
      known = check(path);
      decisions.set(path, known);
    }
    return known;
  }

  async function visible({ source, destination }: StoredRule) {
    if (!(await open(source))) return false;
    if (!(await open(source.replace(/\/$/, '') || '/'))) return false;
    return !destination || open(parts(destination).path);
  }

  return { open, visible, pause, check, policies: [...policies.keys()] };
}

export type Visibility = ReturnType<typeof visibility>;
