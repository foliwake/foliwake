// Integrity failures a store showed this process: an immutable key holding other bytes than its
// address names, or one that a create-only write said exists but that cannot be read. Whatever
// remembers verifications of a store (src/publish/code-artifact.ts) listens and forgets them, so a
// damaged store is checked again instead of trusted from memory.
import type { Store } from './types.js';

type Listener = (store: Pick<Store, 'get'>) => void;

const listeners = new Set<Listener>();

/** Calls `listener` with the store of every integrity failure from now on; returns its removal. */
export function onStoreIntegrityFailure(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reports an integrity failure of `store` to every listener (a failing listener is ignored). */
export function reportStoreIntegrityFailure(store: Pick<Store, 'get'>): void {
  for (const listener of listeners) {
    try {
      listener(store);
    } catch {
      // a listener's own failure must not hide the integrity error being reported
    }
  }
}
