// The remote document of `foliwake dev --remote` (remote-dev.ts): the content kept from a deployed
// page, its compatibility with the local frontend, and the HTML of the dev server itself.

import { parse, serialize, type DefaultTreeAdapterMap } from 'parse5';

import { HTML_CONTRACT } from '../content/index.js';
import type { Diagnostic } from '../content/diagnostics.js';
import {
  DESCRIPTOR_PATH,
  declareComponentFix,
  declaresComponent,
  missingScriptFix,
  missingScriptProblem,
  needsScript,
} from '@foliwake/release-formats/descriptor';
import { CHROME_SLOTS, type ChromeHtml } from '@foliwake/release-formats/site-chrome';
import { toProblem } from './dev-checks.js';
import type { DevProblem } from './dev-reload.js';
import { escapeHtml } from './html.js';
import { type LocalDescriptor, descriptorName } from './remote-dev-code.js';

export type { LocalDescriptor };

// ---------- the remote document ----------

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
type ParentNode = DefaultTreeAdapterMap['parentNode'];

/** The content kept from a remote page. */
export interface RemotePage {
  lang: string | null;
  htmlContract: string | null;
  /** <html data-template>: the page's template on the deployed site. */
  template: string | null;
  title: string;
  description: string | null;
  /** The children of <main>, serialized. */
  body: string;
  /** The children of the <header> and <footer> around <main> (site chrome), serialized; {} without them. */
  chrome: ChromeHtml;
  /** data-component values used in <main> and the chrome, in document order, without duplicates. */
  components: string[];
  /** Whether <main> or the chrome has the engine's video player (an element with `data-embed-src`). */
  embedPlayer: boolean;
}

function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

function attr(element: Element, name: string): string | null {
  return element.attrs.find((a) => a.name === name)?.value ?? null;
}

function children(node: Node): Node[] {
  const own = 'childNodes' in node ? (node as ParentNode).childNodes : [];
  // <template> content is a separate fragment.
  return isElement(node) && node.tagName === 'template' && 'content' in node
    ? [...own, ...(node as DefaultTreeAdapterMap['template']).content.childNodes]
    : own;
}

function find(node: Node, predicate: (element: Element) => boolean): Element | null {
  for (const child of children(node)) {
    if (isElement(child) && predicate(child)) return child;
    const found = find(child, predicate);
    if (found) return found;
  }
  return null;
}

function walk(node: Node, visit: (element: Element) => void): void {
  for (const child of children(node)) {
    if (isElement(child)) visit(child);
    walk(child, visit);
  }
}

function textOf(node: Node): string {
  if (node.nodeName === '#text') return (node as DefaultTreeAdapterMap['textNode']).value;
  return children(node).map(textOf).join('');
}

/** The <header> and <footer> children of <body>, as composeReleasePage wrote them around <main>. */
function chromeLandmarks(body: Element | undefined): Map<keyof ChromeHtml, Element> {
  const landmarks = new Map<keyof ChromeHtml, Element>();
  for (const slot of CHROME_SLOTS) {
    const landmark = body?.childNodes.find((n): n is Element => isElement(n) && n.tagName === slot);
    if (landmark) landmarks.set(slot, landmark);
  }
  return landmarks;
}

// The fragment HTML of a landmark: its children without the line breaks the shell puts around them.
function fragmentHtml(landmark: Element): string {
  return serialize(landmark).replace(/^\n/, '').replace(/\n$/, '');
}

/** Extracts the content of a deployed page; null when the document has no <main>. */
export function extractRemotePage(html: string): RemotePage | null {
  const document = parse(html);
  const root = document.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'html');
  if (!root) return null;
  const head = root.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'head');
  const body = root.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'body');
  const main = body ? find(body, (e) => e.tagName === 'main') : null;
  if (!main) return null;
  const title = head ? find(head, (e) => e.tagName === 'title') : null;
  const meta = head
    ? find(head, (e) => e.tagName === 'meta' && (attr(e, 'name') ?? '').toLowerCase() === 'description')
    : null;
  const landmarks = chromeLandmarks(body);
  const components: string[] = [];
  let embedPlayer = false;
  for (const part of [landmarks.get('header'), main, landmarks.get('footer')]) {
    if (!part) continue;
    walk(part, (element) => {
      const name = attr(element, 'data-component')?.trim();
      if (name && !components.includes(name)) components.push(name);
      if (attr(element, 'data-embed-src') !== null) embedPlayer = true;
    });
  }
  return {
    lang: attr(root, 'lang'),
    htmlContract: attr(root, 'data-html-contract'),
    template: attr(root, 'data-template'),
    title: title ? textOf(title).trim() : '',
    description: meta ? attr(meta, 'content') : null,
    body: serialize(main),
    chrome: Object.fromEntries([...landmarks].map(([slot, landmark]) => [slot, fragmentHtml(landmark)])),
    components,
    embedPlayer,
  };
}

/** Visible text of an HTML document (for the remote's own error pages). */
export function remoteText(html: string): string {
  const document = parse(html);
  const root = document.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'html');
  const body = root?.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'body');
  const parts: string[] = [];
  const collect = (node: Node): void => {
    for (const child of children(node)) {
      if (isElement(child) && (child.tagName === 'script' || child.tagName === 'style')) continue;
      if (child.nodeName === '#text') parts.push((child as DefaultTreeAdapterMap['textNode']).value);
      else collect(child);
      if (isElement(child) && /^(p|h[1-6]|li|div|pre|br|tr)$/.test(child.tagName)) parts.push('\n');
    }
  };
  if (body) collect(body);
  return parts
    .join('')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
    .slice(0, 4000);
}

// A component the remote page plays (the engine's player) that the local descriptor declares without its script.
function missingScriptDevProblem(name: string, descriptor: LocalDescriptor | null): DevProblem {
  const generated = descriptor?.generated ?? false;
  return {
    file: generated ? `components/${name}/` : DESCRIPTOR_PATH,
    line: null,
    column: null,
    code: 'CODE_COMPONENT_NOT_DECLARED',
    message:
      `The remote page uses component "${name}", but ${missingScriptProblem(name, generated)}; ` +
      'it does not play here.',
    fix: `${missingScriptFix(name, generated)}.`,
  };
}

// A component of the remote page that the local descriptor does not declare.
function undeclaredProblem(name: string, descriptor: LocalDescriptor | null, scriptNeeded: boolean): DevProblem {
  const generated = descriptor?.generated ?? false;
  return {
    file: generated ? `components/${name}/` : DESCRIPTOR_PATH,
    line: null,
    column: null,
    code: 'CODE_COMPONENT_NOT_DECLARED',
    message:
      `The remote page uses component "${name}", but ${descriptorName(descriptor)} does not declare it; ` +
      'it is not enhanced here.',
    fix: `${declareComponentFix(name, generated, scriptNeeded)}, or develop against content without it.`,
  };
}

type CompatibilityInput = {
  page: RemotePage;
  descriptor: LocalDescriptor | null;
  descriptorDiagnostics: readonly Diagnostic[];
  engineContract?: number;
};

const REMOTE_PAGE = '(remote page)';

// The remote page has no contract: it does not look like a Foliwake page.
function missingContractProblem(): DevProblem {
  return {
    file: REMOTE_PAGE,
    line: null,
    column: null,
    code: 'REMOTE_CONTRACT_MISSING',
    message: 'The remote page has no <html data-html-contract>; it does not look like a Foliwake page.',
    fix: 'Check the configured URL: it must be the Foliwake origin (preview or live).',
  };
}

// The engine renders another contract than the remote page uses.
function engineContractProblem(remote: string, engineContract: number): DevProblem {
  return {
    file: REMOTE_PAGE,
    line: null,
    column: null,
    code: 'REMOTE_CONTRACT_MISMATCH',
    message: `The remote page uses HTML contract ${remote}, this Foliwake engine renders contract ${engineContract}.`,
    fix:
      `Use a Foliwake version with HTML contract ${remote}, ` +
      `or develop against a site published with contract ${engineContract}.`,
  };
}

// The local descriptor is written for another contract than the remote page uses.
function descriptorContractProblem(remote: string, descriptor: LocalDescriptor): DevProblem {
  const local = JSON.stringify(descriptor.htmlContract);
  return {
    file: descriptor.generated ? 'components/' : DESCRIPTOR_PATH,
    line: null,
    column: null,
    code: 'REMOTE_CONTRACT_MISMATCH',
    message: `${descriptorName(descriptor)} has htmlContract ${local}, the remote page uses ${remote}.`,
    fix: `Develop this frontend against a site with contract ${local}, or update the components to contract ${remote}.`,
  };
}

/** The remote contract equals the engine's and the local descriptor's. */
function contractProblems({ page, descriptor, engineContract = HTML_CONTRACT }: CompatibilityInput): DevProblem[] {
  const remote = page.htmlContract;
  if (remote === null) return [missingContractProblem()];
  const problems: DevProblem[] = [];
  if (remote !== String(engineContract)) problems.push(engineContractProblem(remote, engineContract));
  if (descriptor && String(descriptor.htmlContract) !== remote) {
    problems.push(descriptorContractProblem(remote, descriptor));
  }
  return problems;
}

/** Every component the page uses is declared locally, with its script where the engine's player needs it. */
function declarationProblems({ page, descriptor }: CompatibilityInput): DevProblem[] {
  const declared = descriptor?.components ?? null;
  if (declared === null) return [];
  const undeclared = page.components.filter((name) => !declaresComponent(declared, name, page.embedPlayer));
  return undeclared.map((name) =>
    Object.hasOwn(declared, name)
      ? missingScriptDevProblem(name, descriptor)
      : undeclaredProblem(name, descriptor, needsScript(name, page.embedPlayer)),
  );
}

/** Descriptor errors that affect this page: an unreadable descriptor and missing assets of used components. */
function descriptorErrorProblems({ page, descriptorDiagnostics }: CompatibilityInput): DevProblem[] {
  const affects = (d: Diagnostic) => d.component === null || page.components.includes(d.component);
  return descriptorDiagnostics.filter((d) => d.severity === 'error' && affects(d)).map(toProblem);
}

/**
 * Whether the local frontend can render a remote page: the remote contract
 * equals the engine's and the local descriptor's, every component the page
 * uses is declared locally, and the descriptor (assets present) is valid.
 */
export function compatibilityProblems(input: CompatibilityInput): DevProblem[] {
  return [...contractProblems(input), ...declarationProblems(input), ...descriptorErrorProblems(input)];
}

// ---------- HTML of the dev server itself ----------

export function problemsBanner(title: string, problems: readonly DevProblem[]): string {
  const items = problems
    .map((p) => {
      const where = p.line == null ? p.file : `${p.file}:${p.line}${p.column == null ? '' : `:${p.column}`}`;
      return `<li><code>${escapeHtml(where)}</code> <code>${escapeHtml(p.code)}</code> ${escapeHtml(p.message)}${p.fix ? `<br>Fix: ${escapeHtml(p.fix)}` : ''}</li>`;
    })
    .join('');
  const json = JSON.stringify(problems).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return `<div data-foliwake-dev-banner role="alert" style="font:14px/1.45 system-ui,sans-serif;background:#fff5f5;color:#1b1b1b;border-bottom:4px solid #b00020;padding:10px 16px">
<strong>${escapeHtml(title)}</strong>${items ? `<ol style="margin:6px 0;padding-left:20px">${items}</ol>` : ''}
</div>
<script type="application/json" data-foliwake-dev-problems>${json}</script>`;
}

export function noticeBanner(text: string): string {
  return `<div data-foliwake-dev-banner role="status" style="font:14px/1.45 system-ui,sans-serif;background:#fffaf0;color:#1b1b1b;border-bottom:4px solid #a15c00;padding:10px 16px">${escapeHtml(text)}</div>`;
}

export function renderRemoteErrorPage({
  title,
  lines,
  detail,
}: {
  title: string;
  lines: readonly string[];
  detail?: string | null;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escapeHtml(title)}</title>
  <style>body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem;color:#1b1b1b}h1{font-size:1.4rem}pre{white-space:pre-wrap;background:#f6f6f6;padding:.6rem .8rem;border-left:4px solid #b00020}</style>
</head>
<body data-foliwake-dev-error>
  <h1>${escapeHtml(title)}</h1>
${lines.map((line) => `  <p>${escapeHtml(line)}</p>`).join('\n')}${detail ? `\n  <pre>${escapeHtml(detail)}</pre>` : ''}
  <p style="color:#555">foliwake dev --remote · local diagnostics: <a href="/_dev/diagnostics">/_dev/diagnostics</a></p>
</body>
</html>
`;
}
