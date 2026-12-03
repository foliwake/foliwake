// The history banner and page wrapper (design note §6). A delivery-time
// wrapper only: it is inserted after the stored, composed document is built
// and never changes a stored object. The banner is a custom element with a
// declarative shadow root (isolated from the historical CSS, no script) and a
// plain light-DOM fallback for browsers without declarative shadow DOM.
import { escapeHtml } from '../server/html.js';

export const WRAPPER_VERSION = 'banner/1';
export const ASSET_PREFIX = '/_foliwake-history/';
export const BANNER_CSS_PATH = `${ASSET_PREFIX}banner.css`;
export const PAGE_CSS_PATH = `${ASSET_PREFIX}page.css`;

/** "23 Oct 2026, 18:05 (Europe/Berlin, UTC+02:00)": always with an explicit zone. */
export function formatTime(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const offset = get('timeZoneName').replace(/^GMT$/, 'UTC+00:00').replace(/^GMT/, 'UTC');
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')} (${timeZone}, ${offset})`;
}

export interface BannerInput {
  liveFrom: string;
  approximate: boolean;
  timeZone: string;
  historyUrl: string | null;
  currentUrl: string | null;
  release: string;
  /** Extra notice (e.g. "This page did not exist in this version."). */
  notice?: string | null;
}

export function bannerText({ liveFrom, approximate, timeZone }: Pick<BannerInput, 'liveFrom' | 'approximate' | 'timeZone'>): string {
  return `Viewing published version from ${approximate ? 'approximately ' : ''}${formatTime(liveFrom, timeZone)} — read-only`;
}

const LIMITATION = 'Forms, external resources, embeds and service workers are disabled in history. Links marked ↗ leave this version.';

export function bannerHtml(input: BannerInput): string {
  const text = escapeHtml(bannerText(input));
  const links = [
    input.historyUrl ? `<a part="link" href="${escapeHtml(input.historyUrl)}" rel="noreferrer">Back to history</a>` : '',
    input.currentUrl ? `<a part="link" href="${escapeHtml(input.currentUrl)}" rel="noreferrer">Open current website</a>` : '',
  ].filter(Boolean).join(' ');
  const notice = input.notice ? `<p class="notice">${escapeHtml(input.notice)}</p>` : '';
  const fallbackNotice = input.notice ? ` ${escapeHtml(input.notice)}` : '';
  return `<!-- foliwake history wrapper (${WRAPPER_VERSION}): begin; not part of the published page -->
<foliwake-history-banner data-foliwake-history-wrapper="${WRAPPER_VERSION}" role="region" aria-label="Historical version notice" data-release="${escapeHtml(input.release)}"><template shadowrootmode="open"><link rel="stylesheet" href="${BANNER_CSS_PATH}"><div class="bar"><p class="title"><strong>${text}</strong></p><p class="links">${links}</p>${notice}<p class="limits">${escapeHtml(LIMITATION)}</p></div></template><strong>${text}</strong> ${links}${fallbackNotice}</foliwake-history-banner>
<!-- foliwake history wrapper: end -->
`;
}

export const BANNER_CSS = `:host{all:initial;display:block!important;position:sticky!important;top:0;z-index:2147483647;visibility:visible!important;opacity:1!important}
.bar{font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;background:#3b2a00;color:#fff6dd;padding:8px 16px;border-bottom:3px solid #f0b400;display:flex;flex-wrap:wrap;gap:4px 16px;align-items:baseline}
p{margin:0}
.title{flex:1 1 auto}
a{color:#ffe08a;text-decoration:underline;margin-right:12px}
.notice{flex-basis:100%;color:#ffd0d0;font-weight:600}
.limits{flex-basis:100%;font-size:12px;color:#e8d9b0}
`;

/** Applies to the historical page itself: only the visible marker of links that leave history. */
export const PAGE_CSS = `a[data-foliwake-history-external]::after{content:" \\2197";font-size:.85em}
`;

/**
 * Inserts the wrapper into a composed document: a stylesheet link at the end
 * of <head> and the banner as the first child of <body> (outside <main>).
 */
export function wrapDocument(document: string, banner: string): string {
  const css = `<link rel="stylesheet" href="${PAGE_CSS_PATH}" data-foliwake-history-wrapper="${WRAPPER_VERSION}">\n`;
  const headEnd = document.indexOf('</head>');
  const withCss = headEnd >= 0 ? document.slice(0, headEnd) + css + document.slice(headEnd) : document;
  const bodyStart = withCss.indexOf('<body>');
  if (bodyStart < 0) return banner + withCss;
  const at = bodyStart + '<body>'.length;
  return `${withCss.slice(0, at)}\n${banner}${withCss.slice(at)}`;
}

/** A standalone history document (not-found, unavailable, sign-in): banner + message, no historical code. */
export function messageDocument({ title, lines, banner }: { title: string; lines: string[]; banner: string | null }): string {
  const items = lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head>
<body>
${banner ?? ''}<main><h1>${escapeHtml(title)}</h1>
${items}
</main>
</body></html>
`;
}
