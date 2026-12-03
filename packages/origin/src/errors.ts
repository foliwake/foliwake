// Store state that makes a correct answer impossible right now: 503, never a guess.
export class Unavailable extends Error {}
export class NotFound extends Error {}

export class SiteBindingMismatchError extends Error {
  declare readonly code: 'SITE_BINDING_CONFLICT';

  constructor(message: string) {
    super(message);
    this.name = 'SiteBindingMismatchError';
    this.code = 'SITE_BINDING_CONFLICT';
  }
}
