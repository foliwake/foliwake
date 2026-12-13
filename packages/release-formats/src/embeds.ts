// Players of video services embedded in a page (the `embed` component, content-components.md §4.9).
// The author writes the address of one video; the engine accepts it only when its service is on the
// fixed list below. The engine builds the player address itself, on the service's privacy-friendly host
// with privacy-friendly parameters, and records the player's origin on the page's entry. A live page
// under the strict policy then allows frames from that origin, and from no other (page-csp.ts).
// Nothing is stored by us: the page names the service. Shared by the generator and the origin.

export type EmbedProviderId = 'youtube' | 'vimeo';

export interface EmbedProvider {
  id: EmbedProviderId;
  /** The service's name in messages. */
  name: string;
  /** The origin of its player frame: the only origin a page with this service may frame. */
  frameOrigin: string;
}

export const EMBED_PROVIDERS: Readonly<Record<EmbedProviderId, EmbedProvider>> = Object.freeze({
  youtube: Object.freeze({ id: 'youtube', name: 'YouTube', frameOrigin: 'https://www.youtube-nocookie.com' }),
  vimeo: Object.freeze({ id: 'vimeo', name: 'Vimeo', frameOrigin: 'https://player.vimeo.com' }),
} as const);

export const EMBED_PROVIDER_IDS: readonly EmbedProviderId[] = Object.freeze(['youtube', 'vimeo']);

/** One accepted video: its service, the player address and the address of the video on the service. */
export interface Embed {
  provider: EmbedProviderId;
  frameOrigin: string;
  /** The player, loaded only when the reader asks for it (`data-embed-src`). */
  src: string;
  /** The video on the service's own site: the link a reader follows without JavaScript. */
  href: string;
}

export type EmbedProblemCode = 'COMPONENT_EMBED_URL' | 'COMPONENT_EMBED_PROVIDER';

export type EmbedResult =
  { ok: true; embed: Embed } | { ok: false; code: EmbedProblemCode; message: string; fix: string };

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
/** Embed paths of the right length that name a playlist or a channel's stream, not one video. */
const YOUTUBE_RESERVED = new Set(['videoseries', 'live_stream']);
/**
 * The written form an address must have before it is parsed: `http(s)://`, a host of letters, digits, dots and
 * hyphens (no credentials, no port, not even a default one), then a path, query, fragment or nothing. URL parsing
 * repairs other forms (`https:host`, `https:///host`, backslashes); they are refused instead.
 */
const WRITTEN_FORM = /^https?:\/\/[a-z0-9.-]+(?:[/?#][^\\]*)?$/i;
const VIMEO_ID = /^[1-9]\d{0,11}$/;
const VIMEO_HASH = /^[0-9a-f]{6,20}$/;
/** A start time: seconds (`90`, `90s`) or `1h2m3s` parts. */
const START_TIME = /^(?:(\d{1,2})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/;
const MAX_START_SECONDS = 999_999;

// One video's ID: never the reserved `videoseries` or `live_stream` (YOUTUBE_RESERVED).
const YOUTUBE_VIDEO = String.raw`(?!videoseries\?|live_stream\?)[A-Za-z0-9_-]{11}`;
const YOUTUBE_SRC = String.raw`www\.youtube-nocookie\.com/embed/${YOUTUBE_VIDEO}\?autoplay=1(?:&start=\d{1,6})?`;
// Vimeo wants the private-link hash `h` first, before the other parameters.
const VIMEO_PATH = String.raw`player\.vimeo\.com/video/[1-9]\d{0,11}\?(?:h=[0-9a-f]{6,20}&)?`;
const VIMEO_SRC = `${VIMEO_PATH}${String.raw`dnt=1&autoplay=1(?:#t=\d{1,6}s)?`}`;

/** Every player address the engine builds, and nothing else (the sanitizer's and the frontend's check). */
export const EMBED_SRC_PATTERN = new RegExp(`^https://(?:${YOUTUBE_SRC}|${VIMEO_SRC})$`);

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);
const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com']);

/** Whether `origin` is the player origin of a listed service (the origin never trusts a stored value alone). */
export function isEmbedFrameOrigin(origin: unknown): origin is string {
  return EMBED_PROVIDER_IDS.some((id) => EMBED_PROVIDERS[id].frameOrigin === origin);
}

function problem(code: EmbedProblemCode, message: string, fix: string): EmbedResult {
  return { ok: false, code, message, fix };
}

// Messages never repeat the address: it may carry credentials or signed parameters. A listed host may be named.
function notUnderstood(provider: EmbedProvider, example: string): EmbedResult {
  return problem(
    'COMPONENT_EMBED_URL',
    `This ${provider.name} address does not name one ${provider.name} video.`,
    `Copy the address of the video from ${provider.name}'s Share button, such as ${example}.`,
  );
}

function notListed(): EmbedResult {
  return problem(
    'COMPONENT_EMBED_PROVIDER',
    'The address is not on a video service Foliwake can embed (YouTube, Vimeo).',
    'Use the address of a YouTube or Vimeo video, such as https://www.youtube.com/watch?v=… or ' +
      'https://vimeo.com/…. To show a video from another service, link to it in the text instead.',
  );
}

/** Seconds of a start time (`90`, `90s`, `1m30s`, `1h2m3s`); null when it is not one; 0 for none. */
export function startSeconds(value: string | null): number | null {
  if (value === null || value === '') return 0;
  const match = START_TIME.exec(value);
  if (!match) return null;
  const [hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  const total = hours * 3600 + minutes * 60 + seconds;
  return total <= MAX_START_SECONDS ? total : null;
}

function parsedUrl(value: string): URL | null {
  if (/\s/.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** The ID a YouTube address names (watch, short link, shorts, live, embed), or null. */
function youtubeId(url: URL): string | null {
  const parts = url.pathname.split('/').filter((part) => part !== '');
  if (url.hostname === 'youtu.be') return parts.length === 1 ? parts[0] : null;
  if (parts.length === 1 && parts[0] === 'watch') return url.searchParams.get('v');
  if (parts.length === 2 && ['embed', 'shorts', 'live'].includes(parts[0])) return parts[1];
  return null;
}

function youtubeEmbed(url: URL): EmbedResult {
  const provider = EMBED_PROVIDERS.youtube;
  const id = youtubeId(url);
  const start = startSeconds(url.searchParams.get('t') ?? url.searchParams.get('start'));
  if (id === null || !YOUTUBE_ID.test(id) || YOUTUBE_RESERVED.has(id) || start === null) {
    return notUnderstood(provider, 'https://www.youtube.com/watch?v=<11-character id> or https://youtu.be/<id>');
  }
  const src = `${provider.frameOrigin}/embed/${id}?autoplay=1${start > 0 ? `&start=${start}` : ''}`;
  const href = `https://www.youtube.com/watch?v=${id}${start > 0 ? `&t=${start}s` : ''}`;
  return { ok: true, embed: { provider: provider.id, frameOrigin: provider.frameOrigin, src, href } };
}

/** The video ID and the private-link hash a Vimeo address names, or null. */
function vimeoParts(url: URL): { id: string; hash: string | null } | null {
  const parts = url.pathname.split('/').filter((part) => part !== '');
  if (url.hostname === 'player.vimeo.com') {
    if (parts.length !== 2 || parts[0] !== 'video') return null;
    return { id: parts[1], hash: url.searchParams.get('h') };
  }
  if (parts.length === 1 || parts.length === 2) return { id: parts[0], hash: parts[1] ?? url.searchParams.get('h') };
  return null;
}

function vimeoEmbed(url: URL): EmbedResult {
  const provider = EMBED_PROVIDERS.vimeo;
  const parts = vimeoParts(url);
  const hash = parts?.hash?.toLowerCase() ?? null;
  const time = /^#t=(.*)$/.exec(url.hash)?.[1] ?? (url.hash === '' ? null : '?');
  const start = startSeconds(time);
  const valid = parts !== null && VIMEO_ID.test(parts.id) && (hash === null || VIMEO_HASH.test(hash));
  if (!valid || start === null) return notUnderstood(provider, 'https://vimeo.com/<number>');
  const at = start > 0 ? `#t=${start}s` : '';
  const src = `${provider.frameOrigin}/video/${parts.id}?${hash ? `h=${hash}&` : ''}dnt=1&autoplay=1${at}`;
  const href = `https://vimeo.com/${parts.id}${hash ? `/${hash}` : ''}${at}`;
  return { ok: true, embed: { provider: provider.id, frameOrigin: provider.frameOrigin, src, href } };
}

/**
 * The embed an author's address names, or the problem with it. Accepted: http(s) addresses of a listed
 * service, without credentials or a port. The player address is built here, never copied from the input.
 */
export function parseEmbedUrl(value: string): EmbedResult {
  const url = parsedUrl(value);
  const isHttp = url !== null && (url.protocol === 'https:' || url.protocol === 'http:');
  if (!url || !isHttp || !WRITTEN_FORM.test(value) || url.port) {
    return problem(
      'COMPONENT_EMBED_URL',
      'The address is not written as the https:// address of a video (no user name, password or port).',
      'Write the full address of the video, such as https://www.youtube.com/watch?v=… or https://vimeo.com/….',
    );
  }
  if (YOUTUBE_HOSTS.has(url.hostname)) return youtubeEmbed(url);
  if (VIMEO_HOSTS.has(url.hostname)) return vimeoEmbed(url);
  return notListed();
}
