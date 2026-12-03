// The block catalog navigator (like Storybook): one
// page with a sidebar of every block and its examples, and a canvas that shows
// ONE block at a time. Used by `foliwake dev` (/_dev/blocks, developer view) and
// by the author catalog (/_foliwake/blocks, preview and dev).
//
// The canvas is an iframe of the one-block page (<catalog path>/<name>), which
// is the site's page shell with only that block's stylesheets and the site's own
// loader. A frame, because the loader (scripts/components.js, a file of each
// site) runs once per document and never disposes its blocks (host.signal is
// never aborted, there is no re-scan): switching blocks inside one document
// would keep the previous blocks' listeners, timers, React roots and
// stylesheets. Removing the frame ends its document, so all of that goes with
// it; a frame also gives the width presets real media queries. The selection is
// the URL hash (#block-<name>, #block-<name>/<example>; the older
// #<name>--<example> anchors still resolve). Server-rendered markup, one inline
// script, no dependency; without JavaScript the overview links open the
// one-block pages.
import { escapeHtml } from './html.js';

export interface NavExample {
  id: string;
  title: string;
  /** error diagnostics of the example (developer view) */
  errors: number;
}

export interface NavBlock {
  name: string;
  label: string;
  examples: NavExample[];
  /** error diagnostics of the example file itself (developer view) */
  errors: number;
  /** the block has no example file yet */
  missing: boolean;
}

export interface NavigatorPage {
  title: string;
  lang: string;
  /** catalog path without trailing slash: the one-block pages are `<base>/<name>` */
  base: string;
  /** HTML of the overview's introduction */
  intro: string;
  /** shows example error counts (developer view) */
  diagnostics: boolean;
  blocks: readonly NavBlock[];
}

const NAV_STYLE = `
:root { --fwn-text: #18181b; --fwn-muted: #52525b; --fwn-bg: #ffffff; --fwn-side: #f4f4f5; --fwn-line: #d4d4d8; --fwn-accent: #1d4ed8; --fwn-select: #dbe4ff; --fwn-stage: #e4e4e7; --fwn-error: #b00020; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --fwn-text: #e4e4e7; --fwn-muted: #a1a1aa; --fwn-bg: #18181b; --fwn-side: #1f1f23; --fwn-line: #3f3f46; --fwn-accent: #93b4ff; --fwn-select: #263354; --fwn-stage: #0f0f12; --fwn-error: #ff6b81; } }
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fwn-text); background: var(--fwn-bg); }
.fwn { display: grid; grid-template-columns: 17rem minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); height: 100vh; height: 100dvh; }
.fwn-top { grid-column: 1 / -1; display: flex; align-items: center; gap: .6rem; padding: .5rem .9rem; border-bottom: 1px solid var(--fwn-line); }
.fwn-top strong { font-size: 15px; }
.fwn-top a { color: var(--fwn-accent); margin-left: auto; font-size: 13px; }
.fwn-menu { display: none; }
.fwn-side { overflow: auto; background: var(--fwn-side); border-right: 1px solid var(--fwn-line); padding: .6rem .5rem 2rem; }
.fwn-filter { width: 100%; padding: .4rem .55rem; font: inherit; border: 1px solid var(--fwn-line); border-radius: .4rem; background: var(--fwn-bg); color: inherit; }
.fwn-count { margin: .35rem .2rem .5rem; color: var(--fwn-muted); font-size: 12px; }
.fwn-list, .fwn-list ul { list-style: none; margin: 0; padding: 0; }
.fwn-list ul { padding-left: 1.35rem; }
.fwn-row { display: flex; align-items: center; }
.fwn-twisty { flex: none; width: 1.35rem; height: 1.6rem; padding: 0; border: 0; background: none; color: var(--fwn-muted); cursor: pointer; font-size: 11px; }
.fwn-twisty[aria-expanded="true"] { transform: rotate(90deg); }
.fwn-spacer { flex: none; width: 1.35rem; }
.fwn-list a { flex: 1; display: flex; align-items: center; gap: .35rem; min-width: 0; padding: .25rem .45rem; border-radius: .35rem; color: inherit; text-decoration: none; }
.fwn-list a:hover { background: var(--fwn-select); }
.fwn-list a:focus-visible { outline: 2px solid var(--fwn-accent); outline-offset: -2px; }
.fwn-list a[aria-current] { background: var(--fwn-select); font-weight: 600; box-shadow: inset 3px 0 0 var(--fwn-accent); }
.fwn-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fwn-badge { margin-left: auto; flex: none; font: 600 11px/1 system-ui, sans-serif; padding: .15rem .35rem; border-radius: 1rem; background: var(--fwn-line); color: var(--fwn-text); }
.fwn-badge + .fwn-badge { margin-left: 0; }
.fwn-badge.error { background: var(--fwn-error); color: #fff; }
.fwn-empty { color: var(--fwn-muted); padding: .4rem; }
.fwn-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.fwn-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .9rem; padding: .45rem .9rem; border-bottom: 1px solid var(--fwn-line); }
.fwn-current { font-weight: 600; margin-right: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.fwn-current code { font-weight: 400; color: var(--fwn-muted); }
.fwn-group { display: inline-flex; border: 1px solid var(--fwn-line); border-radius: .4rem; overflow: hidden; }
.fwn-group button { font: inherit; font-size: 12px; padding: .25rem .55rem; border: 0; background: var(--fwn-bg); color: inherit; cursor: pointer; }
.fwn-group button + button { border-left: 1px solid var(--fwn-line); }
.fwn-group button[aria-pressed="true"] { background: var(--fwn-accent); color: var(--fwn-bg); }
.fwn-toolbar a { color: var(--fwn-accent); font-size: 12px; }
.fwn-notice { margin: .6rem .9rem 0; padding: .4rem .6rem; border-left: 4px solid var(--fwn-error); background: var(--fwn-side); }
.fwn-overview { overflow: auto; padding: 1rem 1.4rem 3rem; }
.fwn-overview h1 { margin: .2rem 0 .6rem; font-size: 1.6rem; }
.fwn-overview table { border-collapse: collapse; margin-top: 1rem; }
.fwn-overview th, .fwn-overview td { text-align: left; padding: .35rem .9rem .35rem 0; border-bottom: 1px solid var(--fwn-line); }
.fwn-overview td.num { text-align: right; }
.fwn-overview a { color: var(--fwn-accent); }
.fwn-stage { flex: 1; min-height: 0; overflow: auto; padding: .75rem; background: var(--fwn-stage); }
.fwn-box { height: 100%; width: 100%; max-width: 100%; margin: 0 auto; resize: horizontal; overflow: hidden; background: #fff; border: 1px solid var(--fwn-line); border-radius: .3rem; }
.fwn-box iframe { display: block; width: 100%; height: 100%; border: 0; }
[hidden] { display: none !important; }
@media (max-width: 767px) {
  .fwn { grid-template-columns: minmax(0, 1fr); }
  .fwn-menu { display: inline-block; font: inherit; padding: .25rem .6rem; border: 1px solid var(--fwn-line); border-radius: .4rem; background: var(--fwn-side); color: inherit; }
  .fwn-side { display: none; position: fixed; z-index: 10; top: 2.7rem; left: 0; bottom: 0; width: min(20rem, 88vw); box-shadow: 0 0 1.5rem rgb(0 0 0 / .35); }
  .fwn[data-open="true"] .fwn-side { display: block; }
  .fwn-stage { padding: .4rem; }
}
`;

// One inline script (no backquotes or template expressions in it: it is a TS template string).
const NAV_SCRIPT = `
(() => {
  'use strict';
  const root = document.querySelector('[data-catalog-nav]');
  const base = root.dataset.frameBase;
  const list = document.getElementById('fwn-list');
  const filter = document.getElementById('fwn-filter');
  const count = document.getElementById('fwn-count');
  const empty = document.getElementById('fwn-empty');
  const overview = document.getElementById('fwn-overview');
  const stage = document.getElementById('fwn-stage');
  const box = document.getElementById('fwn-box');
  const current = document.getElementById('fwn-current');
  const openLink = document.getElementById('fwn-open');
  const notice = document.getElementById('fwn-notice');
  const menu = document.getElementById('fwn-menu');
  const pageTitle = document.title;
  const blocks = Array.from(list.querySelectorAll('li[data-block]'));
  const byName = new Map(blocks.map((li) => [li.dataset.block, li]));
  const stored = (key) => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };
  const store = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  let width = stored('fw-catalog-width');
  let theme = stored('fw-catalog-theme');
  let selection = { block: null, example: null };
  let frame = null;
  let shown = null;

  const exampleItem = (li, id) => Array.from(li.querySelectorAll('li[data-example]')).find((ex) => ex.dataset.example === id) || null;

  function parse(hash) {
    let h = hash.replace(/^#/, '');
    try { h = decodeURIComponent(h); } catch {}
    if (h === '') return { block: null, example: null };
    let m = /^block-([a-z][a-z0-9-]*?)(?:\\/(.+))?$/.exec(h);
    if (m && byName.has(m[1])) return { block: m[1], example: m[2] || null };
    return { block: null, example: null, unknown: h };
  }

  function setExpanded(li, on) {
    const button = li.querySelector('.fwn-twisty');
    const sub = li.querySelector('ul');
    if (!button || !sub) return;
    button.setAttribute('aria-expanded', String(on));
    sub.hidden = !on;
  }

  function frameUrl(name, example) {
    return base + encodeURIComponent(name) + (theme ? '?theme=' + theme : '') + (example ? '#' + encodeURIComponent(name + '--' + example) : '');
  }

  function unmount() {
    if (!frame) return;
    frame.remove(); // ends the frame's document: its blocks, listeners, timers and stylesheets go with it
    frame = null;
    shown = null;
  }

  function mount(name, example) {
    const url = frameUrl(name, example);
    if (frame && shown && shown.block === name && shown.theme === theme) {
      try {
        if (example) frame.contentWindow.location.replace(url); // same document: a fragment navigation
        else frame.contentWindow.scrollTo(0, 0);
        return;
      } catch {}
    }
    unmount();
    frame = document.createElement('iframe');
    frame.title = 'Examples of ' + byName.get(name).dataset.label;
    frame.dataset.block = name;
    frame.src = url;
    frame.addEventListener('load', () => {
      // "/" in the canvas focuses the filter too (the listener ends with the frame's document)
      try { frame.contentDocument.addEventListener('keydown', onSlash); } catch {}
    });
    box.append(frame);
    shown = { block: name, theme };
  }

  function mark() {
    for (const a of list.querySelectorAll('[aria-current]')) a.removeAttribute('aria-current');
    for (const li of blocks) li.classList.remove('is-selected');
    let link = list.querySelector('a[data-overview]');
    if (selection.block) {
      const li = byName.get(selection.block);
      li.classList.add('is-selected');
      setExpanded(li, true);
      const ex = selection.example ? exampleItem(li, selection.example) : null;
      link = ex ? ex.querySelector('a') : li.querySelector('a[data-nav]');
    }
    link.setAttribute('aria-current', 'page');
    if (!link.hidden && link.getClientRects().length > 0) link.scrollIntoView({ block: 'nearest' });
  }

  function select() {
    const parsed = parse(location.hash);
    notice.hidden = true;
    if (parsed.unknown) { notice.textContent = 'Nothing named "' + parsed.unknown + '" in this catalog.'; notice.hidden = false; }
    let { block, example } = parsed;
    if (block && example && !exampleItem(byName.get(block), example)) {
      notice.textContent = 'The block "' + block + '" has no example "' + example + '".';
      notice.hidden = false;
      example = null;
    }
    selection = { block, example };
    mark();
    setOpen(false);
    if (!block) {
      unmount();
      overview.hidden = false;
      stage.hidden = true;
      openLink.hidden = true;
      current.textContent = 'Overview';
      document.title = pageTitle;
      return;
    }
    const li = byName.get(block);
    const ex = example ? exampleItem(li, example) : null;
    current.textContent = li.dataset.label + ' ';
    const code = document.createElement('code');
    code.textContent = ':::' + block;
    current.append(code);
    if (ex) current.append(' \\u203a ' + ex.dataset.title);
    document.title = li.dataset.label + ' \\u2013 ' + pageTitle;
    overview.hidden = true;
    stage.hidden = false;
    openLink.hidden = false;
    openLink.href = frameUrl(block, example);
    mount(block, example);
  }

  function applyWidth() {
    box.style.width = width ? width + 'px' : '';
    for (const b of root.querySelectorAll('[data-width]')) b.setAttribute('aria-pressed', String(b.dataset.width === width));
  }
  function applyTheme() {
    for (const b of root.querySelectorAll('[data-theme-choice]')) b.setAttribute('aria-pressed', String(b.dataset.themeChoice === theme));
  }
  root.querySelector('.fwn-toolbar').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.width !== undefined) { width = button.dataset.width; store('fw-catalog-width', width); applyWidth(); }
    if (button.dataset.themeChoice !== undefined) {
      theme = button.dataset.themeChoice;
      store('fw-catalog-theme', theme);
      applyTheme();
      if (selection.block) mount(selection.block, selection.example); // a new document with the scheme
      if (selection.block) openLink.href = frameUrl(selection.block, selection.example);
    }
  });

  function applyFilter() {
    const q = filter.value.trim().toLowerCase();
    let visible = 0;
    for (const li of blocks) {
      const own = q === '' || li.dataset.search.includes(q);
      let inner = false;
      for (const ex of li.querySelectorAll('li[data-example]')) {
        const match = own || ex.dataset.search.includes(q);
        ex.hidden = !match;
        if (q !== '' && !own && match) inner = true;
      }
      li.hidden = !(own || inner);
      if (!li.hidden) visible++;
      setExpanded(li, inner || li.classList.contains('is-selected'));
    }
    count.textContent = q === '' ? blocks.length + ' block(s)' : visible + ' of ' + blocks.length + ' block(s)';
    empty.hidden = visible > 0;
  }
  filter.addEventListener('input', applyFilter);
  filter.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (filter.value) { filter.value = ''; applyFilter(); } else { filter.blur(); setOpen(false); }
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      const first = links()[0];
      if (first) first.focus();
    }
  });

  const links = () => Array.from(list.querySelectorAll('a')).filter((a) => a.getClientRects().length > 0);
  list.addEventListener('keydown', (event) => {
    const items = links();
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    const a = items[i];
    const li = a.closest('li[data-block]');
    switch (event.key) {
      case 'ArrowDown': if (items[i + 1]) items[i + 1].focus(); break;
      case 'ArrowUp': (i === 0 ? filter : items[i - 1]).focus(); break;
      case 'Home': items[0].focus(); break;
      case 'End': items[items.length - 1].focus(); break;
      case 'ArrowRight':
        if (li && a.hasAttribute('data-nav')) {
          const sub = li.querySelector('ul');
          if (sub && sub.hidden) setExpanded(li, true);
          else if (items[i + 1]) items[i + 1].focus();
        }
        break;
      case 'ArrowLeft':
        if (li && a.hasAttribute('data-nav')) setExpanded(li, false);
        else if (li) li.querySelector('a[data-nav]').focus();
        break;
      default: return;
    }
    event.preventDefault();
  });
  list.addEventListener('click', (event) => {
    const button = event.target.closest('.fwn-twisty');
    if (button) setExpanded(button.closest('li[data-block]'), button.getAttribute('aria-expanded') !== 'true');
  });

  function setOpen(on) {
    root.dataset.open = String(on);
    menu.setAttribute('aria-expanded', String(on));
  }
  menu.addEventListener('click', () => {
    const on = root.dataset.open !== 'true';
    setOpen(on);
    if (on) filter.focus();
  });

  function onSlash(event) {
    const t = event.target;
    const editing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !editing) {
      event.preventDefault();
      setOpen(true);
      filter.focus();
      filter.select();
    } else if (event.key === 'Escape' && root.dataset.open === 'true' && !editing) {
      setOpen(false);
    }
  }
  document.addEventListener('keydown', onSlash);
  window.addEventListener('hashchange', select);

  for (const b of root.querySelectorAll('.fwn-toolbar [hidden]')) if (b.tagName === 'DIV') b.hidden = false;
  applyWidth();
  applyTheme();
  applyFilter();
  select();
  root.dataset.ready = 'true';
})();
`;

/**
 * The script of a one-block page: inside the navigator's frame it marks
 * <html data-catalog-framed> (the "All blocks" link is hidden there); with `?theme=dark|light` (the navigator's
 * colour toggle) it sets <html data-theme> (the loader's host.theme reads it)
 * and turns the page's `prefers-color-scheme` media rules on or off, which a
 * frame cannot take from its parent. Stylesheets of other origins cannot be
 * read and keep the browser's scheme.
 */
export const CANVAS_THEME_SCRIPT = `<script>
(() => {
  if (window.top !== window) document.documentElement.setAttribute('data-catalog-framed', '');
  const theme = new URLSearchParams(location.search).get('theme');
  if (theme !== 'dark' && theme !== 'light') return;
  const html = document.documentElement;
  html.dataset.theme = theme;
  html.style.colorScheme = theme;
  const scheme = /\\(\\s*prefers-color-scheme\\s*:\\s*(dark|light)\\s*\\)/g;
  const done = new WeakSet();
  const fix = (rules) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule && rule.media.mediaText.includes('prefers-color-scheme')) {
        rule.media.mediaText = rule.media.mediaText.replace(scheme, (all, value) => (value === theme ? '(min-width: 0px)' : '(max-width: -1px)'));
      }
      if (rule.cssRules) fix(rule.cssRules);
    }
  };
  const sheet = (s) => { if (!s || done.has(s)) return; try { fix(s.cssRules); done.add(s); } catch {} };
  for (const s of document.styleSheets) sheet(s);
  document.addEventListener('load', (event) => { if (event.target instanceof HTMLLinkElement) sheet(event.target.sheet); }, true);
  document.addEventListener('DOMContentLoaded', () => { for (const s of document.styleSheets) sheet(s); });
})();
</script>`;

function badge(text: string, error = false): string {
  return `<span class="fwn-badge${error ? ' error' : ''}">${escapeHtml(text)}</span>`;
}

function sidebarBlock(block: NavBlock, diagnostics: boolean): string {
  const name = escapeHtml(block.name);
  const errors = block.errors + block.examples.reduce((sum, e) => sum + e.errors, 0);
  const search = `${block.name} ${block.label}`.toLowerCase();
  const badges = block.missing ? badge('no example') : `${badge(String(block.examples.length))}${diagnostics && errors > 0 ? badge(`${errors} error(s)`, true) : ''}`;
  const examples = block.examples.map((e) => {
    const id = escapeHtml(e.id);
    return `<li data-example="${id}" data-title="${escapeHtml(e.title)}" data-search="${escapeHtml(`${e.id} ${e.title}`.toLowerCase())}"><div class="fwn-row"><a href="#block-${name}/${id}"><span class="fwn-name">${escapeHtml(e.title)}</span>${diagnostics && e.errors > 0 ? badge(`${e.errors} error(s)`, true) : ''}</a></div></li>`;
  });
  const twisty = examples.length > 0
    ? `<button type="button" class="fwn-twisty" tabindex="-1" aria-expanded="false" aria-controls="fwn-ex-${name}" aria-label="${escapeHtml(`Examples of ${block.label}`)}">&#9656;</button>`
    : '<span class="fwn-spacer"></span>';
  const sub = examples.length > 0 ? `<ul id="fwn-ex-${name}" hidden>${examples.join('')}</ul>` : '';
  return `<li data-block="${name}" data-label="${escapeHtml(block.label)}" data-search="${escapeHtml(search)}"><div class="fwn-row">${twisty}<a href="#block-${name}" data-nav><span class="fwn-name">${escapeHtml(block.label)}</span>${badges}</a></div>${sub}</li>`;
}

function overviewRow(block: NavBlock, base: string, diagnostics: boolean): string {
  const name = escapeHtml(block.name);
  const errors = block.errors + block.examples.reduce((sum, e) => sum + e.errors, 0);
  const examples = block.missing ? 'no example' : String(block.examples.length);
  return `<tr data-block="${name}"><td><a href="${escapeHtml(`${base}/${block.name}`)}" data-overview-link="${name}">${escapeHtml(block.label)}</a></td><td><code>:::${name}</code></td><td class="num">${examples}</td>${diagnostics ? `<td class="num">${errors}</td>` : ''}</tr>`;
}

/** The navigator page: a whole HTML document. */
export function renderCatalogNavigator(page: NavigatorPage): string {
  const blocks = [...page.blocks].sort((a, b) => a.label.localeCompare(b.label, page.lang) || (a.name < b.name ? -1 : 1));
  const frameBase = `${page.base}/`;
  const head = `<tr><th>Block</th><th>Markdown</th><th>Examples</th>${page.diagnostics ? '<th>Errors</th>' : ''}</tr>`;
  return `<!doctype html>
<html lang="${escapeHtml(page.lang)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(page.title)}</title>
  <link rel="icon" href="data:,">
  <style>${NAV_STYLE}</style>
</head>
<body>
<div class="fwn" data-catalog-nav data-frame-base="${escapeHtml(frameBase)}" data-open="false">
<header class="fwn-top"><button type="button" class="fwn-menu" id="fwn-menu" aria-controls="fwn-side" aria-expanded="false">Blocks</button><strong>${escapeHtml(page.title)}</strong></header>
<nav class="fwn-side" id="fwn-side" aria-label="Blocks">
<input type="search" class="fwn-filter" id="fwn-filter" placeholder="Filter (press /)" aria-label="Filter blocks and examples" aria-controls="fwn-list" autocomplete="off">
<p class="fwn-count" id="fwn-count" aria-live="polite">${blocks.length} block(s)</p>
<ul class="fwn-list" id="fwn-list">
<li><div class="fwn-row"><span class="fwn-spacer"></span><a href="#" data-overview><span class="fwn-name">Overview</span></a></div></li>
${blocks.map((block) => sidebarBlock(block, page.diagnostics)).join('\n')}
</ul>
<p class="fwn-empty" id="fwn-empty" hidden>No block or example matches.</p>
</nav>
<main class="fwn-main">
<div class="fwn-toolbar" role="toolbar" aria-label="Canvas">
<span class="fwn-current" id="fwn-current">Overview</span>
<div class="fwn-group" role="group" aria-label="Width" hidden><button type="button" data-width="" aria-pressed="true">Full</button><button type="button" data-width="768" aria-pressed="false">Tablet 768</button><button type="button" data-width="375" aria-pressed="false">Mobile 375</button></div>
<div class="fwn-group" role="group" aria-label="Colour scheme" hidden><button type="button" data-theme-choice="" aria-pressed="true">Auto</button><button type="button" data-theme-choice="light" aria-pressed="false">Light</button><button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button></div>
<a id="fwn-open" target="_blank" rel="noopener" hidden>Open alone</a>
</div>
<p class="fwn-notice" id="fwn-notice" role="status" hidden></p>
<section class="fwn-overview" id="fwn-overview" aria-labelledby="fwn-title">
<h1 id="fwn-title">${escapeHtml(page.title)}</h1>
${page.intro}
<table><thead>${head}</thead><tbody>
${blocks.map((block) => overviewRow(block, page.base, page.diagnostics)).join('\n')}
</tbody></table>
</section>
<div class="fwn-stage" id="fwn-stage" hidden><div class="fwn-box" id="fwn-box"></div></div>
</main>
</div>
<script>${NAV_SCRIPT}</script>
</body>
</html>
`;
}
