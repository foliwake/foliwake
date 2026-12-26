// Work a person would lose by leaving: text that is typed and not saved, files chosen and not sent, a change whose
// outcome is not known. A screen holds the way out while it has such work (`useHold`), and every way out asks here
// first: the hash (Back, a link, another site) in shell/use-route.ts, closing the tab in this file, and Escape or the
// close button of the dialog or drawer that holds it (`leave` of its hold). One dialog asks (LeaveDialog.tsx).
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';

export interface LeaveQuestion {
  /** What is lost, a sentence for each thing held. */
  texts: string[];
  proceed: () => void;
  stay: () => void;
}

export interface Hold {
  text: string;
  /** Runs at once when the person leaves: ends what was not sent yet. */
  onLeave?: (() => unknown) | undefined;
}

/** A wish to leave that waits for an answer: past every hold, or past the one with this id. */
interface Asked {
  proceed: () => void;
  id: string | undefined;
}

export class LeaveGuard {
  readonly #holds = new Map<string, Hold>();
  #asked: Asked | null = null;
  #question: LeaveQuestion | null = null;
  readonly #listeners = new Set<() => void>();

  hold(id: string, hold: Hold): () => void {
    this.#holds.set(id, hold);
    this.#lookAgain();
    return () => {
      if (this.#holds.get(id) === hold) this.#holds.delete(id);
      this.#lookAgain();
    };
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
    this.#asked = { proceed, id };
    this.#look();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  /**
   * What is held can change while the question is open (a change is sent, or saved). The question says what holds now,
   * and is over when nothing does. A hold that is only replaced is gone for a moment, so this waits for the new one.
   */
  #lookAgain(): void {
    if (this.#asked !== null) queueMicrotask(() => this.#look());
  }

  #look(): void {
    if (this.#asked === null) return;
    const held = this.#heldFor(this.#asked);
    if (held.length === 0) return this.#letGo();
    const texts = [...new Set(held.map(([, { text }]) => text))];
    // An answer counts for the question it was given to: one that was replaced meanwhile is not on the screen yet.
    const question: LeaveQuestion = {
      texts,
      proceed: () => this.#question === question && this.#letGo(),
      stay: () => this.#question === question && this.#stay(),
    };
    this.#ask(question);
  }

  #heldFor({ id }: Asked): [string, Hold][] {
    return [...this.#holds].filter(([each]) => id === undefined || each === id);
  }

  #letGo(): void {
    const asked = this.#asked;
    if (asked === null) return;
    this.#asked = null;
    for (const [id, { onLeave }] of this.#heldFor(asked)) {
      this.#holds.delete(id);
      onLeave?.();
    }
    this.#ask(null);
    asked.proceed();
  }

  #stay(): void {
    this.#asked = null;
    this.#ask(null);
  }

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

/**
 * Holds the way out while `text` is not null; `leave` asks about this hold alone, for its own close button. `onLeave`
 * runs at once when the person leaves in spite of it.
 */
export function useHold(text: string | null, onLeave?: () => unknown): { leave: (proceed: () => void) => void } {
  const guard = useContext(LeaveGuardContext);
  const id = useId();
  const latest = useRef(onLeave);
  latest.current = onLeave;
  useEffect(
    () => (text === null ? undefined : guard.hold(id, { text, onLeave: () => latest.current?.() })),
    [guard, id, text],
  );
  const leave = useCallback((proceed: () => void) => guard.leave(proceed, id), [guard, id]);
  return useMemo(() => ({ leave }), [leave]);
}

/** The question that waits for an answer. */
export function useLeaveQuestion(guard: LeaveGuard): LeaveQuestion | null {
  const [question, setQuestion] = useState(guard.question);
  useEffect(() => guard.subscribe(() => setQuestion(guard.question)), [guard]);
  return question;
}
