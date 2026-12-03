// The signed tokens of the preview hand-over (preview-gate.ts): a ticket and a cookie, each a base64url JSON
// body and an HMAC of it with a key of this process. `p` is the purpose (a ticket is never accepted as a
// cookie), `e` the expiry (epoch ms). After a restart every token is invalid and the browser goes through
// the hand-over again.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type Purpose = 'ticket' | 'cookie';

export interface PreviewSigner {
  sign(claims: { p: Purpose; e: number } & Record<string, unknown>): string;
  /** The claims of a valid, unexpired token of this purpose; null otherwise. */
  verify(token: string | null, purpose: Purpose): Record<string, unknown> | null;
}

export function createPreviewSigner(now: () => number): PreviewSigner {
  const key = randomBytes(32);
  const mac = (text: string) => createHmac('sha256', key).update(text).digest('base64url');
  return {
    sign(claims) {
      const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return `${body}.${mac(body)}`;
    },
    verify(token, purpose) {
      const [body, signature, extra] = (token ?? '').split('.');
      if (!body || !signature || extra !== undefined) return null;
      const expected = Buffer.from(mac(body));
      const given = Buffer.from(signature);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      try {
        const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
        return claims.p === purpose && typeof claims.e === 'number' && claims.e > now() ? claims : null;
      } catch {
        return null;
      }
    },
  };
}
