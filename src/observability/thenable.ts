// Whether a function's result is a promise (or any thenable): wrappers that end something when the
// work ends (a span, the vetting of an error) wait for it then, and otherwise end at once.

export const isThenable = (value: unknown): value is PromiseLike<unknown> => value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as { then?: unknown }).then === 'function';
