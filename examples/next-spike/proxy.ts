import { NextResponse, type NextRequest } from 'next/server';
// CSP_MODE=A: 'self' 'unsafe-inline' everywhere. CSP_MODE=B: nonce on /lessons and /preview, A elsewhere.
const base = "default-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; report-uri /csp-report";
export function proxy(request: NextRequest) {
  const p = request.nextUrl.pathname;
  const nonceRoute = process.env.CSP_MODE === 'B' && (p.startsWith('/lessons') || p.startsWith('/preview'));
  if (!nonceRoute) {
    const csp = `${base}; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'`;
    const res = NextResponse.next(); res.headers.set('Content-Security-Policy', csp); return res;
  }
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = `${base}; script-src 'self' 'nonce-${nonce}'${process.env.CSP_B_HASH ? " 'sha256-7mu4H06fwDCjmnxxr/xNHyuQC6pLTHr4M2E4jXw5WZs='" : ''}; style-src 'self' 'nonce-${nonce}'; style-src-attr 'unsafe-inline'`;
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce); headers.set('Content-Security-Policy', csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set('Content-Security-Policy', csp);
  return res;
}
export const config = { matcher: [{ source: '/((?!_next/static|_next/image|foliwake-code|csp-report|favicon.ico).*)' }] };
