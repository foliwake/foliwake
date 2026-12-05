// The HTML of the approval page. No script: plain forms, so the page needs nothing from the content
// security policy but inline styles, the inline mark and favicon, and this server's two faces.

import { plainPage } from '../shared/plain-page.js';
import type { PendingRequest } from './device-flow.js';

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escape(value)}">`;

const ALERT_GLYPH =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 16H3z M12 10v4.5 M12 17.2v.1" fill="none" ' +
  'stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>';

/** A register mark with a check: the computer is signed in. */
const DONE_GLYPH =
  '<svg class="mark done" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="10" fill="none" ' +
  'stroke="currentColor" stroke-width="1.8"/><path d="M20 3v34 M3 20h34" stroke="currentColor" stroke-width="1.3"/>' +
  '<path d="M15.5 20.5l3.2 3.2 6-6.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" ' +
  'stroke-linejoin="round"/></svg>';

export interface EnterCodePageInput {
  csrf: string;
  error?: string;
  /** The page was opened from a link that carried a code: the code is not used, only the reason explained. */
  fromLink?: boolean;
}

const LINK_NOTE =
  `<p class="caution">${ALERT_GLYPH}<span>A link cannot approve a sign-in: type the code from your own ` +
  'terminal. If someone sent you this link, do not continue.</span></p>';

export function enterCodePage({ csrf, error, fromLink = false }: EnterCodePageInput): string {
  return plainPage(
    'Sign in a computer',
    `<h1>Enter the code from your terminal</h1>
${error ? `<p class="error">${escape(error)}</p>` : ''}${fromLink ? LINK_NOTE : ''}
<form method="post" action="/device">${hidden('csrf', csrf)}<div class="field"><label for="code">Code</label>
<input class="code" id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false"
 placeholder="XXXX-XXXX" required aria-describedby="code-hint">
<p class="hint" id="code-hint">Shown where you ran <code>foliwake login</code>, or in the extension's panel.</p></div>
<button type="submit">Continue</button></form>`,
  );
}

/** `2026-12-02 10:04 UTC (3 minutes ago)`: when the sign-in was started, for the person to compare. */
function startedText(startedAt: number, now: number): string {
  const utc = new Date(startedAt).toISOString().slice(0, 16).replace('T', ' ');
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  return `${utc} UTC (${minutes === 0 ? 'less than a minute' : `${minutes} minute${minutes === 1 ? '' : 's'}`} ago)`;
}

const reported = (text: string): string => `<span class="rep">· ${text}</span>`;

/** What the server saw of the request, what the device says about itself (marked as such), and who it acts as. */
function requestFacts({ request, browserAddress, email, memberships, now }: Omit<ApprovePageInput, 'csrf'>): string {
  const address = request.address ?? 'not recorded';
  const device = `${escape(request.host)}, ${escape(request.client)}`;
  return `<dl class="facts">
<dt>Computer</dt><dd>${device} ${reported('reported by the device, not checked by this server')}</dd>
<dt>Started</dt><dd>${startedText(request.startedAt, now)}</dd>
<dt>From</dt><dd>${escape(address)} ${reported(`this browser: ${escape(browserAddress)}`)}</dd>
<dt>Acts as</dt><dd><strong>${escape(email)}</strong></dd>
<dt>May do</dt><dd>${escape(memberships)} ${reported('now, and later as your account changes')}</dd>
</dl>`;
}

export interface ApprovePageInput {
  csrf: string;
  request: PendingRequest;
  browserAddress: string;
  email: string;
  memberships: string;
  now: number;
}

const decision = (action: string, fields: string, label: string, secondary = false): string =>
  `<form method="post" action="${action}">${fields}<button type="submit"${secondary ? ' class="secondary"' : ''}>` +
  `${label}</button></form>`;

export function approvePage(input: ApprovePageInput): string {
  const code = escape(input.request.userCode);
  const fields = hidden('csrf', input.csrf) + hidden('code', input.request.userCode);
  return plainPage(
    'Approve sign-in',
    `<h1>Approve this sign-in?</h1>
<p class="codebox"><span>Code</span><strong>${code}</strong><span>Check that your terminal shows the same.</span></p>
${requestFacts(input)}
<p class="caution">${ALERT_GLYPH}<span>Approve only a sign-in you started yourself, just now, on a computer in front
 of you.</span></p>
<div class="actions">${decision('/device/approve', fields, 'Approve')}
${decision('/device/deny', fields, 'Deny', true)}</div>`,
  );
}

export function refusedPage(message: string): string {
  return plainPage(
    'Not signed in',
    `<h1>This sign-in cannot approve computers</h1><p class="error">${escape(message)}</p>`,
  );
}

/** `computer`: the name the device reported, when the request was still known. */
export function donePage(approved: boolean, computer?: string | null): string {
  if (!approved) {
    return plainPage(
      'Denied',
      '<h1>Sign-in denied</h1><p>The computer was not signed in. You can close this page.</p>',
    );
  }
  const name = computer ? escape(computer) : 'The computer';
  return plainPage(
    'Signed in',
    `${DONE_GLYPH}<h1>${name} is signed in</h1><p>Return to your terminal. You can close this page.</p>
<p class="hint">Sign it out any time in the dashboard, under Signed-in computers.</p>`,
  );
}
