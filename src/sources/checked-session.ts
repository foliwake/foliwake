// A plugin session as the coordinator calls it: every method of SourceSession
// checked to exist, called with the session as `this`, and close() at most once.
// The optional view methods of foliwake/plugin-api are called only when `has` says the session has them.

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A plugin session whose methods were checked (checkSession). */
export interface CheckedSession {
  call(name: SessionMethod | OptionalMethod, args: unknown[]): Promise<unknown>;
  /** Whether the session has an optional method (foliwake/plugin-api). */
  has(name: OptionalMethod): boolean;
  close(): Promise<void>;
}

/** The methods a SourceSession must have. */
export const SESSION_METHODS = ['checkConnection', 'beginScan', 'listItems', 'readPage', 'readMedia', 'close'] as const;

type SessionMethod = Exclude<(typeof SESSION_METHODS)[number], 'close'>;

/** The optional methods of a SourceSession: one item for an author's view, its status, a table file, a Sheet tab. */
export const OPTIONAL_METHODS = ['readItem', 'openMedia', 'statItem', 'readTableFile', 'readTable', 'listCollectionDocuments', 'readCollectionDocument'] as const;

type OptionalMethod = (typeof OPTIONAL_METHODS)[number];

/** The session `value` as CheckedSession, or null when it lacks a method of SourceSession. */
export function checkSession(value: unknown): CheckedSession | null {
  if (!isRecord(value)) return null;
  for (const name of SESSION_METHODS) if (typeof value[name] !== 'function') return null;
  const method = (name: string): ((...args: unknown[]) => unknown) | null => {
    const fn: unknown = value[name];
    return typeof fn === 'function' ? (...args: unknown[]): unknown => Reflect.apply(fn, value, args) : null;
  };
  let closed = false;
  return {
    async call(name, args) {
      const fn = method(name);
      if (!fn) throw new Error(`session has no ${name}()`);
      return fn(...args);
    },
    has: (name) => method(name) !== null,
    async close() {
      if (closed) return;
      closed = true;
      const fn = method('close');
      if (fn) await fn();
    },
  };
}
