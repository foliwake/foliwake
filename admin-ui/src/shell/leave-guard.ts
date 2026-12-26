// Work a person would lose by leaving: text that is typed and not saved, files chosen and not sent, a change whose
// outcome is not known. A screen holds the way out while it has such work (`useHold`), and every way out asks here
// first: the hash (Back, a link, another site) in shell/use-route.ts, closing the tab in this file, and Escape or the
// close button of the dialog or drawer that holds it (`leave` of its hold). One dialog asks (LeaveDialog.tsx).
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState } from 'react';

export interface LeaveQuestion {
  /** What is lost, a sentence for each thing held. */
  texts: string[];
  proceed: () => void;
  stay: () => void;
}

export class LeaveGuard {
  readonly #holds = new Map<string, string>();
  #question: LeaveQuestion | null = null;
  readonly #listeners = new Set<() => void>();

  hold(id: string, text: string): () => void {
    this.#holds.set(id, text);
    return () => void this.#holds.delete(id);
  }

  get isHeld(): boolean {
    return this.#holds.size > 0;
  }

  get question(): LeaveQuestion | null {
    return this.#question;
  }

  /**
   * Leaves at once when nothing is held (by `id`, when only that one is left), else asks first. An answer lets go of
   * what it was asked about, so nothing asks twice.
   */
  leave(proceed: () => void, id?: string): void {
    const ids = id === undefined ? [...this.#holds.keys()] : [id].filter((each) => this.#holds.has(each));
    if (ids.length === 0) return proceed();
    const letGo = () => {
      for (const each of ids) this.#holds.delete(each);
      this.#ask(null);
      proceed();
    };
    const texts = [...new Set(ids.map((each) => this.#holds.get(each)!))];
    this.#ask({ texts, proceed: letGo, stay: () => this.#ask(null) });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #ask(question: LeaveQuestion | null): void {
    this.#question = question;
    for (const listener of this.#listeners) listener();
  }
}

/** The guard of the dashboard: one page has one address bar and one tab. */
export const leaveGuard = new LeaveGuard();

export const LeaveGuardContext = createContext(leaveGuard);

/** Asks the browser to confirm when the tab closes or reloads over held work. */
export function useTabGuard(guard: LeaveGuard): void {
  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      if (guard.isHeld) event.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [guard]);
}

/** Holds the way out while `text` is not null; `leave` asks about this hold alone, for its own close button. */
export function useHold(text: string | null): { leave: (proceed: () => void) => void } {
  const guard = useContext(LeaveGuardContext);
  const id = useId();
  useEffect(() => (text === null ? undefined : guard.hold(id, text)), [guard, id, text]);
  const leave = useCallback((proceed: () => void) => guard.leave(proceed, id), [guard, id]);
  return useMemo(() => ({ leave }), [leave]);
}

/** The question that waits for an answer. */
export function useLeaveQuestion(guard: LeaveGuard): LeaveQuestion | null {
  const [question, setQuestion] = useState(guard.question);
  useEffect(() => guard.subscribe(() => setQuestion(guard.question)), [guard]);
  return question;
}
