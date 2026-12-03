// The banner of an author's view: outside <main>, so the page body is what preview would show. It says that
// this is a view (not published, nothing stored), what it was compiled with, and lists the page's problems
// with where they are in the document. The same problems are in a JSON script for tools (the extension).
import { escapeHtml } from '@foliwake/release-formats/html';

import type { ViewDiagnostic } from './schemas.js';

export interface BannerFacts {
  title: string | null;
  revision: string;
  code: string;
  provisional: boolean;
  diagnostics: readonly ViewDiagnostic[];
}

const STYLE = [
  'position:sticky;top:0;z-index:2147483647;margin:0;padding:.5em 1em;font:14px/1.45 system-ui,sans-serif',
  'background:#1d2733;color:#fff;box-shadow:0 1px 4px rgba(0,0,0,.3)',
].join(';');
const LIST_STYLE = 'margin:.4em 0 0;padding-left:1.2em;max-height:40vh;overflow:auto';

/** What is not checked in a view: the site-wide checks preview makes over every page. */
export const NOT_CHECKED =
  'Not checked in this view: links to other pages, page paths taken by other pages, image files. Preview checks them.';

function problemItem(d: ViewDiagnostic): string {
  const where = [d.line === null ? null : `line ${d.line}`, d.where].filter(Boolean).join(', ');
  const fix = d.fix ? ` <em>${escapeHtml(d.fix)}</em>` : '';
  const color = d.severity === 'error' ? '#ffb4a9' : '#ffe08a';
  const place = where ? ` <small>(${escapeHtml(where)})</small>` : '';
  return `<li><strong style="color:${color}">${escapeHtml(d.code)}</strong> ${escapeHtml(d.message)}${place}${fix}</li>`;
}

function summary(diagnostics: readonly ViewDiagnostic[]): string {
  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.length - errors;
  if (diagnostics.length === 0) return 'No problems found.';
  return `${errors} error(s), ${warnings} warning(s).`;
}

function headLine(facts: BannerFacts): string {
  const page = facts.provisional ? 'new page (not synced yet)' : 'page';
  const document = `document ${escapeHtml(facts.revision)}`;
  const code = `live code ${escapeHtml(facts.code.slice(0, 15))}`;
  return `<strong>Author view</strong> — not published, nothing saved · ${page} · ${document} · ${code}`;
}

/** The count line; red when there is an error, so a closed list cannot hide one. */
function countLine(diagnostics: readonly ViewDiagnostic[]): string {
  const hasError = diagnostics.some((d) => d.severity === 'error');
  const style = hasError ? ' style="color:#ffb4a9;font-weight:600"' : '';
  return `<span${style}>${escapeHtml(summary(diagnostics))}</span>`;
}

const NOTE_STYLE = 'opacity:.75;font-size:12px';

/**
 * The problems list stays closed until the author opens it: over the page the banner is the
 * head and the count, the count says whether to look. A page without problems has nothing to open.
 */
function problemsDetails(diagnostics: readonly ViewDiagnostic[]): string {
  const note = `<div style="${NOTE_STYLE}">${escapeHtml(NOT_CHECKED)}</div>`;
  if (diagnostics.length === 0) return note;
  const list = `<ul style="${LIST_STYLE}">${diagnostics.map(problemItem).join('')}</ul>`;
  const label = `${countLine(diagnostics)} Show the problems`;
  const toggle = `<summary style="cursor:pointer">${label}</summary>`;
  return `<details data-foliwake-view-details>${toggle}${list}${note}</details>`;
}

/** The banner element. */
export function viewBanner(facts: BannerFacts): string {
  const count = facts.diagnostics.length === 0 ? ` · ${escapeHtml(summary(facts.diagnostics))}` : '';
  const head = `<div>${headLine(facts)}${count}</div>`;
  return `<aside data-foliwake-view role="note" style="${STYLE}">${head}${problemsDetails(facts.diagnostics)}</aside>`;
}

/** The problems as JSON for tools, safe inside a <script> element. */
export function problemsScript(diagnostics: readonly ViewDiagnostic[]): string {
  const json = JSON.stringify(diagnostics).replace(/</g, '\\u003c');
  return `<script type="application/json" data-foliwake-view-problems>${json}</script>`;
}
