// Embedded video, click to load (content-components.md §4.9).
// The generated HTML is a link to the video on its service; the page makes no request to the service.
// When the reader activates the link (click, Enter), this module puts the service's player in its place:
// an <iframe> whose address the engine built (`data-embed-src`, checked again here) with the link's title.
// Modified clicks (new tab, new window) keep following the link. If the page's policy refuses the player's
// frame (the history view), the link comes back and the next activation follows it.

// The same rule as the engine's EMBED_SRC_PATTERN (release-formats embeds.ts): listed services only.
const PLAYER = new RegExp(
  '^https://(?:www\\.youtube-nocookie\\.com/embed/(?!videoseries\\?|live_stream\\?)[A-Za-z0-9_-]{11}' +
    '\\?autoplay=1(?:&start=\\d{1,6})?' +
    '|player\\.vimeo\\.com/video/[1-9]\\d{0,11}\\?(?:h=[0-9a-f]{6,20}&)?dnt=1&autoplay=1(?:#t=\\d{1,6}s)?)$',
);
const ALLOW = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
const SANDBOX = 'allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox';

const initialized = new WeakSet();

const field = (owner, name) => owner.querySelector(`:scope > [data-field="${name}"]`);

function isPlainActivation(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function playerFrame(src, title) {
  const frame = document.createElement('iframe');
  frame.title = title;
  frame.allow = ALLOW;
  frame.allowFullscreen = true;
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.setAttribute('sandbox', SANDBOX);
  frame.dataset.field = 'player';
  frame.src = src;
  return frame;
}

// The origin a violation names, or null when it names none (`inline`, an empty or broken value).
function originOf(uri) {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

// Whether a violation event is the enforced refusal of this frame (a report-only policy refuses nothing).
// The browser reports it at the frame element; a report at the document counts when it names exactly the
// player's origin.
function refusesFrame(event, frame, origin) {
  if (event.disposition !== 'enforce' || event.effectiveDirective !== 'frame-src') return false;
  if (event.target === frame) return true;
  return event.target === document && originOf(event.blockedURI) === origin;
}

// The policy refused the frame: remove it, show the link again (with the focus it had) and let it work as a link.
function watchRefusal(root, link, frame, src, signal) {
  const origin = new URL(src).origin;
  const onViolation = (event) => {
    if (!refusesFrame(event, frame, origin)) return;
    document.removeEventListener('securitypolicyviolation', onViolation, true);
    const hadFocus = document.activeElement === frame;
    frame.remove();
    link.hidden = false;
    root.dataset.embedState = 'refused';
    if (hadFocus) link.focus();
  };
  // Kept while the player is on the page; removed on refusal or when the page's host lets the block go.
  document.addEventListener('securitypolicyviolation', onViolation, { capture: true, signal });
}

function play(root, link, src, signal) {
  const title = field(link, 'title')?.textContent.trim() ?? '';
  const frame = playerFrame(src, title);
  watchRefusal(root, link, frame, src, signal);
  link.after(frame);
  link.hidden = true;
  root.dataset.embedState = 'playing';
  frame.focus();
}

// `host.signal` (blocks contract): when the host aborts it, the block's listeners go with it.
export default function init(root, host) {
  const signal = host?.signal;
  if (initialized.has(root)) return;
  const link = field(root, 'url');
  const src = root.dataset.embedSrc ?? '';
  if (!link || link.tagName !== 'A' || !PLAYER.test(src)) throw new Error('embed: incomplete embed markup');
  initialized.add(root);
  const onClick = (event) => {
    if (event.defaultPrevented || !isPlainActivation(event) || root.dataset.embedState === 'refused') return;
    event.preventDefault();
    play(root, link, src, signal);
  };
  link.addEventListener('click', onClick, { signal });
}
