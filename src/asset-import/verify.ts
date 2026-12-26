// `--verify`: what a visitor gets. For every page path of the site, the complete answers of the two hosts, live and
// preview, are compared: the status and the whole HTML, with <head>, shell, header and footer, and the status and text
// of `.plain.html`. The address of an image is the hash of its bytes, so a wrong picture anywhere in the HTML shows.
//
// The hosts differ by design in the things listed at `asPreview`, which the origin composes for live only
// (packages/origin/src/live-delivery.ts, packages/release-formats/src/release-page.ts, head-tags.ts, media-urls.ts).
// They are taken out of the live answer as the exact text the origin writes for that page; what is left has to be equal
// to the last byte. One of them holds a picture: preview pages name no page image (og:image). So the stored images each
// page lists, its page image among them, are compared as well, by the server's storage graph.
import { escapeHtml } from '@foliwake/release-formats/html';
import { previewMediaUrls } from '@foliwake/release-formats/media-urls';

import { ImportError } from './plan.js';
import type { ImportServer } from './server.js';

export interface Hosts {
  /** Origins. */
  live: string;
  preview: string;
  /** The password of the preview's user `preview`; null: it asks for none. */
  password: string | null;
}

interface Answer {
  status: number;
  text: string;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function answerOf(url: string, headers: Record<string, string>): Promise<Answer> {
  for (let tried = 1; ; tried += 1) {
    const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(60_000) }).catch(
      (error: unknown) => {
        if (tried === 5) throw new ImportError(`${url} does not answer (${String(error)}).`);
        return null;
      },
    );
    const isBusy = response === null || response.status === 429 || response.status >= 500;
    if (!isBusy || tried === 5) return { status: response!.status, text: await response!.text() };
    await pause(500 * 2 ** tried);
  }
}

interface SiteDocument {
  live: { url: string } | null;
  media: { cdn: string | null };
}

/** What a host's own document says of the site (docs/contracts/discovery.md). */
async function siteDocument(host: string, headers: Record<string, string>): Promise<SiteDocument> {
  const { status, text } = await answerOf(`${host}/.well-known/foliwake.json`, headers);
  if (status === 200) return JSON.parse(text) as SiteDocument;
  const hint = status === 401 ? '; name the variable with its password: --preview-password-env' : '';
  throw new ImportError(`${host} answers ${status} for its site document${hint}.`);
}

/** What the comparison needs to know of the site. */
interface Site {
  /** The public address canonical links are made with; null: none. */
  liveUrl: string | null;
  cdn: string | null;
}

/** `text` without the first `part`, if it is there. */
function without(text: string, part: string, instead = ''): string {
  const at = text.indexOf(part);
  return at === -1 ? text : text.slice(0, at) + instead + text.slice(at + part.length);
}

/** The text between `before` and the next `after`; null when it is not there. */
function between(text: string, before: string, after: string): string | null {
  const at = text.indexOf(before);
  if (at === -1) return null;
  const start = at + before.length;
  const end = text.indexOf(after, start);
  return end === -1 ? null : text.slice(start, end);
}

/** Image addresses of the CDN that resizes live images, as the preview host serves them. */
function withoutCdn(html: string, cdn: string | null): string {
  if (cdn === null) return html;
  const keys = html
    .split('/media/')
    .slice(1)
    .map((rest) => `media/${rest.slice(0, rest.search(/[^0-9a-z.]/))}`);
  return previewMediaUrls(Buffer.from(html), cdn, keys).toString();
}

/** A live page as the preview host would serve it. Everything the two write differently, and nothing else: */
export function asPreview(html: string, path: string, { liveUrl, cdn }: Site): string {
  // 1. The channel, on <html>.
  let page = without(html, ' data-env="live"', ' data-env="preview"');
  // 2. The address of the page: the canonical link, the link of its own language, og:url. Live only, with a `liveUrl`.
  if (liveUrl !== null) {
    const address = escapeHtml(`${liveUrl}${path}`);
    const language = between(page, '<html lang="', '"') ?? '';
    page = without(page, `\n<link rel="canonical" href="${address}">`);
    page = without(page, `\n<link rel="alternate" hreflang="${language}" href="${address}">`);
    page = without(page, `\n<meta property="og:url" content="${address}">`);
    // 3. The page image, which needs an address too, and the card made for it. Compared by `images`, below.
    const image = between(page, '\n<meta property="og:image" content="', '">\n<meta name="twitter:card"');
    if (image !== null) {
      page = without(page, `\n<meta property="og:image" content="${image}">`);
      const card = '\n<meta name="twitter:card" content="summary';
      page = without(page, `${card}_large_image">`, `${card}">`);
    }
  }
  // 4. The site's `delivery.assetPrefix` before addresses of code and media, as the import map has it.
  const code = between(page, '<script type="importmap">{"imports":{"@foliwake/block-kit":"', '/code/');
  if (code) page = page.replaceAll(`"${code}/code/`, '"/code/').replaceAll(`${code}/media/`, '/media/');
  // 5. The addresses of an image CDN in `srcset`.
  return withoutCdn(page, cdn);
}

/** Where two texts part, as each has it. */
function firstDifference(live: string, preview: string): string {
  let at = 0;
  while (at < live.length && live[at] === preview[at]) at += 1;
  const from = Math.max(live.lastIndexOf('<', at), at - 60, 0);
  const shown = (text: string) => JSON.stringify(text.slice(from, at + 100));
  return `\n    live    ${shown(live)}\n    preview ${shown(preview)}`;
}

function compared(what: string, live: Answer, preview: Answer): string[] {
  if (live.status !== preview.status) return [`${what}: live answers ${live.status}, preview ${preview.status}`];
  return live.text === preview.text ? [] : [`${what}: ${firstDifference(live.text, preview.text)}`];
}

export interface Verdict {
  paths: number;
  differences: string[];
}

const AT_ONCE = 4;

/** Compares the hosts on every path either has a page at. Refuses a site whose releases change meanwhile. */
export async function compareHosts(server: ImportServer, hosts: Hosts): Promise<Verdict> {
  const before = await server.pages();
  if (before.live === null || before.preview === null) {
    throw new ImportError('The site needs a live release and a preview.');
  }
  const { media } = await siteDocument(hosts.live, {});
  const basic = Buffer.from(`preview:${hosts.password}`).toString('base64');
  const signIn: Record<string, string> = hosts.password === null ? {} : { authorization: `Basic ${basic}` };
  // The preview host tells the address the site is configured with; a live host tells the one it was asked at.
  const { live } = await siteDocument(hosts.preview, signIn);
  const site: Site = { liveUrl: live?.url ?? null, cdn: media?.cdn ?? null };

  async function differencesAt(path: string): Promise<string[]> {
    const at = path.split('/').map(encodeURIComponent).join('/');
    const [live, preview] = await Promise.all([answerOf(hosts.live + at, {}), answerOf(hosts.preview + at, signIn)]);
    const plain = `${path === '/' ? '/index' : at}.plain.html`;
    const [livePlain, previewPlain] = await Promise.all([
      answerOf(hosts.live + plain, {}),
      answerOf(hosts.preview + plain, signIn),
    ]);
    const found = [
      ...compared(path, { ...live, text: asPreview(live.text, path, site) }, preview),
      ...compared(`${path} (.plain.html)`, { ...livePlain, text: withoutCdn(livePlain.text, site.cdn) }, previewPlain),
    ];
    if (livePlain.status !== 200 || previewPlain.status !== 200) return found;
    const onLive = await server.images('live', path);
    const onPreview = await server.images('preview', path);
    const gone = onLive.filter((key) => !onPreview.includes(key));
    const added = onPreview.filter((key) => !onLive.includes(key));
    if (gone.length + added.length > 0) {
      const example = `${gone[0] ?? 'none'} → ${added[0] ?? 'none'}`;
      found.push(`${path} (stored images, page image included): ${gone.length} gone, ${added.length} new: ${example}`);
    }
    return found;
  }

  const paths = [...new Set(before.pages.flatMap((page) => [page.path, page.livePath ?? page.path]))].sort();
  const differences: string[] = [];
  for (let at = 0; at < paths.length; at += AT_ONCE) {
    differences.push(...(await Promise.all(paths.slice(at, at + AT_ONCE).map(differencesAt))).flat());
  }
  const after = await server.pages();
  if (after.live !== before.live || after.preview !== before.preview) {
    throw new ImportError('The site was published or previewed while it was compared. Run this again.');
  }
  return { paths: paths.length, differences };
}
