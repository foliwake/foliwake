// The headers of every answer of the dashboard's listener (server.ts), and why its policy lets it frame a file.
//
// `frame-src blob:` is for the browser's own viewer of a PDF in Media (admin-ui/src/screens/media/viewers/pdf.tsx).
// A blob: address can only be made by a script of the page itself, and no address of the network can be framed. Its
// type is what that script says: a frame gets a blob whose type is `application/pdf`, never what a file says it is. A
// page in a blob would belong to the dashboard's origin; this policy goes with it and would still stop its scripts.
//
// `frame-ancestors 'self'`, not 'none': a blob takes this policy over, and Safari then lets nobody frame it, this page
// included. Nothing else becomes possible: by `frame-src` a page of the dashboard cannot frame the dashboard, and to
// any other origin 'self' refuses the same as 'none'.
const POLICY = ["default-src 'self'", "img-src 'self' blob:", 'frame-src blob:', "frame-ancestors 'self'"];

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  // For a browser that does not know `frame-ancestors`; every other one goes by that.
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': POLICY.join('; '),
});
