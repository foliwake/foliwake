// A question that may never be answered, given a time.

/** `work`, or the error of `late` when it did not settle within `ms`. What is late is left behind, never waited for. */
export function within<T>(ms: number, work: Promise<T>, late: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(late()), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
