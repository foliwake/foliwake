// The answer to a question a screen asks the server, for as long as it is the answer to that question. When another
// question takes its place, or the same is asked again, the old answer is gone at once: nothing on the screen is said,
// counted or allowed by it. A failure is an answer of its own, never "none" or zero.
import { useCallback, useEffect, useState } from 'react';

import { ApiError } from '../../api/api-error';

export interface Failure {
  code: string;
  message: string;
}

export const failureOf = (error: unknown): Failure => ({
  code: error instanceof ApiError ? error.code : 'ERROR',
  message: error instanceof Error ? error.message : String(error),
});

export interface Asked<T> {
  /** Null while the question is on its way, and after a failure. */
  answer: T | null;
  failure: Failure | null;
  /** Asks the same again. */
  ask: () => void;
}

type Question<T> = () => Promise<T>;

interface Told<T> {
  question: Question<T>;
  turn: number;
  answer: T | null;
  failure: Failure | null;
}

/** `question`: another function is another question, so it is memoized by what it asks; null asks nothing. */
export function useAnswer<T>(question: Question<T> | null): Asked<T> {
  const [turn, setTurn] = useState(0);
  const [told, setTold] = useState<Told<T> | null>(null);
  useEffect(() => {
    if (question === null) return;
    let isCurrent = true;
    question().then(
      (answer) => isCurrent && setTold({ question, turn, answer, failure: null }),
      (error: unknown) => isCurrent && setTold({ question, turn, answer: null, failure: failureOf(error) }),
    );
    return () => void (isCurrent = false);
  }, [question, turn]);
  const ask = useCallback(() => setTurn((now) => now + 1), []);
  const isOfNow = told !== null && told.question === question && told.turn === turn;
  return { answer: isOfNow ? told.answer : null, failure: isOfNow ? told.failure : null, ask };
}
