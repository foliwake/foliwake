// The signal a provider of readers is given. An exception in a listener of an ordinary signal is thrown again outside of
// any caller, where nobody can catch it, and ends the process: one fault in a provider would stop every site of the
// server. This signal drops what its own listeners throw.

type Callback = (event: Event) => unknown;
type Listener = Callback | { handleEvent: Callback };
type Options = Parameters<AbortSignal['addEventListener']>[2];

async function callListener(listener: Listener, signal: AbortSignal, event: Event): Promise<void> {
  try {
    await (typeof listener === 'function' ? listener.call(signal, event) : listener.handleEvent(event));
  } catch {
    // The provider's own fault. Its answer is late already, and the log says that.
  }
}

/** The signal of `controller`, whose listeners cannot end the process. */
export function guardedSignal({ signal }: AbortController): AbortSignal {
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  const guards = new WeakMap<Listener, Callback>();
  const guardOf = (listener: Listener): Callback => {
    const guard = guards.get(listener) ?? ((event: Event) => void callListener(listener, signal, event));
    guards.set(listener, guard);
    return guard;
  };
  let onabort: Callback | null = null;
  return Object.defineProperties(signal, {
    addEventListener: {
      value: (type: string, listener: Listener | null, options?: Options) => {
        if (listener !== null) add(type, guardOf(listener), options);
      },
    },
    removeEventListener: {
      value: (type: string, listener: Listener | null, options?: Options) => {
        if (listener !== null) remove(type, guardOf(listener), options);
      },
    },
    onabort: {
      get: () => onabort,
      set: (listener: Callback | null) => {
        if (onabort !== null) remove('abort', guardOf(onabort));
        onabort = typeof listener === 'function' ? listener : null;
        if (onabort !== null) add('abort', guardOf(onabort));
      },
    },
  });
}
