// The HTML of the approval page. No script: plain forms, so the page needs
// nothing from the content security policy but inline styles and the inline favicon.

import { FAVICON_LINK } from '../shared/favicon.js';
import type { PendingRequest } from './device-flow.js';

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Foliwake</title>${FAVICON_LINK}
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f;background:#fafafa}
h1{font-size:1.4rem}code{font-size:1.3rem;letter-spacing:.1em}
label{display:block;margin:.8rem 0 .3rem}input{font:inherit;padding:.4rem;width:100%;box-sizing:border-box}
button{font:inherit;padding:.4rem 1rem;margin:.8rem .5rem 0 0}.note{color:#555;font-size:.9rem}.error{color:#a00}
</style></head><body>${body}</body></html>`;
}

const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escape(value)}">`;

export interface EnterCodePageInput {
  csrf: string;
  error?: string;
  /** The page was opened from a link that carried a code: the code is not used, only the reason explained. */
  fromLink?: boolean;
}

export function enterCodePage({ csrf, error, fromLink = false }: EnterCodePageInput): string {
  const linkNote = fromLink
    ? '<p class="note">A link cannot approve a sign-in. If someone sent you this link, do not continue.</p>'
    : '';
  return page(
    'Enter code',
    `<h1>Enter the code from your terminal</h1>
${error ? `<p class="error">${escape(error)}</p>` : ''}${linkNote}
<p>Type the code shown where you started the sign-in: your own terminal, or the extension's panel.</p>
<form method="post" action="/device">${hidden('csrf', csrf)}<label for="code">Code</label>
<input id="code" name="code" autocomplete="off" placeholder="XXXX-XXXX" required>
<button type="submit">Continue</button></form>`,
  );
}

/** `2026-12-02 10:04 UTC (3 minutes ago)`: when the sign-in was started, for the person to compare. */
function startedText(startedAt: number, now: number): string {
  const utc = new Date(startedAt).toISOString().slice(0, 16).replace('T', ' ');
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  return `${utc} UTC (${minutes === 0 ? 'less than a minute' : `${minutes} minute${minutes === 1 ? '' : 's'}`} ago)`;
}

/** What the server saw of the request, then what the device says about itself, marked as such. */
function requestFacts(request: PendingRequest, browserAddress: string, now: number): string {
  const address = request.address ?? 'not recorded';
  return `<p>Started from: <strong>${escape(address)}</strong> (this browser: ${escape(browserAddress)})<br>
Started at: ${startedText(request.startedAt, now)}</p>
<p class="note">Reported by the device, not checked by this server:<br>
Computer: ${escape(request.host)}<br>Client: ${escape(request.client)}</p>`;
}

export interface ApprovePageInput {
  csrf: string;
  request: PendingRequest;
  browserAddress: string;
  email: string;
  memberships: string;
  now: number;
}

export function approvePage({ csrf, request, browserAddress, email, memberships, now }: ApprovePageInput): string {
  const fields = hidden('csrf', csrf) + hidden('code', request.userCode);
  return page(
    'Approve sign-in',
    `<h1>Approve this sign-in?</h1>
<p>Code <code>${escape(request.userCode)}</code></p>
<p>Approve only a sign-in you started yourself, just now, on a computer in front of you.</p>
${requestFacts(request, browserAddress, now)}
<p>It will act as <strong>${escape(email)}</strong>,
with what your account may do now and later: ${escape(memberships)}.</p>
<form method="post" action="/device/approve">${fields}<button type="submit">Approve</button></form>
<form method="post" action="/device/deny">${fields}<button type="submit">Deny</button></form>`,
  );
}

export function refusedPage(message: string): string {
  return page('Not signed in', `<h1>This sign-in cannot approve computers</h1><p class="error">${escape(message)}</p>`);
}

export function donePage(approved: boolean): string {
  return page(
    approved ? 'Approved' : 'Denied',
    approved ? '<h1>Signed in</h1><p>You can close this page and return to your terminal.</p>' : '<h1>Sign-in denied</h1><p>The computer was not signed in. You can close this page.</p>',
  );
}
