// The credential checks of google-drive-markdown: whether a text (a name, an ID) or a Markdown
// page carries a secret of the source, in any form a reader could get back (see reader-view.ts).

/*
 * Every check is a disjunction over the secrets, each decided alone: a secret's verdict depends
 * only on the text and that secret, never on the other secrets. The one shared quantity is the
 * work budget of assembledFrom (fail closed when it runs out), and the work a secret costs is again
 * fixed by the text and that secret. So checking a set of secrets equals checking any partition
 * of it with the budget left after the other parts: incremental.ts relies on that.
 */
import { constituentSecrets } from '@foliwake/google-docs/secrets';

import { decodeEscapes, noSpace, readerView, withoutHtml, type ReaderView } from './reader-view.js';

/** The version of these checks and of the reader view they read: change it with any change of what they find. */
export const CHECKER_VERSION = 'gdm-leaks-1';

/**
 * Only the characters a key's text is made of (base64 alphabet and hex): what a reader sees once
 * Markdown emphasis, inline HTML, comments, line breaks or spacing inserted into a key are rendered
 * away. Compared only for secrets with at least SKELETON_MIN such characters.
 */
const skeleton = (text: string) => text.replace(/[^A-Za-z0-9+/=]/g, '');
const SKELETON_MIN = 20;

/**
 * The prefix function of `text` (KMP): pi[i] is the length of the longest proper prefix of
 * text.slice(0, i + 1) that is also its suffix.
 */
function prefixFunction(text: string) {
  const pi = new Int32Array(text.length);
  for (let i = 1, k = 0; i < text.length; i += 1) {
    while (k > 0 && text[i] !== text[k]) {
      k = pi[k - 1] ?? 0;
    }
    if (text[i] === text[k]) k += 1;
    pi[i] = k;
  }
  return pi;
}

/**
 * KMP search of `right` in `left`, linear (at most 2 × left.length steps): `contains` when
 * `right` occurs in `left`, and `lengths`, every k > 0 for which the last k characters of
 * `left` are the first k of `right`. `pi`: prefixFunction(right).
 */
function overlaps(left: string, right: string, pi = prefixFunction(right)): { contains: boolean; lengths: number[] } {
  let q = 0;
  let contains = false;
  for (let i = 0; i < left.length; i += 1) {
    if (q === right.length) q = pi[q - 1] ?? 0;
    while (q > 0 && left[i] !== right[q]) {
      q = pi[q - 1] ?? 0;
    }
    if (left[i] === right[q]) q += 1;
    if (q === right.length) contains = true;
  }
  const lengths: number[] = [];
  for (; q > 0; q = pi[q - 1] ?? 0) {
    lengths.push(q);
  }
  return { contains, lengths };
}

/**
 * The work (characters compared) one markdownLeaks scan, its YAML values included, may spend in
 * assembledFrom before it fails closed.
 */
export const SCAN_WORK = 200_000_000;

/**
 * Whether `secret` can be read off a page made of `fragments` placed next to each other in ANY
 * order: inside one fragment, or as the end of one fragment, then whole fragments, then the start
 * of one. The rendered order of fields, captions and text is the site's (component schemas, block
 * fields), not the Markdown's, so this does not depend on it: it holds for every order a renderer
 * can choose. Fail closed: it can also hold for an order no renderer produces (a false positive
 * needs the secret's pieces in the page already), and it holds when the work budget runs out.
 * `secret`: whitespace-free; `fragments`: whitespace-free, non-empty; `budget`: characters left to
 * compare, shared by the calls of one scan: when it runs out the answer is true (fail closed).
 */
export function assembledFrom(
  secret: string,
  fragments: Iterable<string>,
  budget: { work: number } = { work: Number.POSITIVE_INFINITY },
) {
  const n = secret.length;
  if (n === 0) return false;
  budget.work -= 2 * n;
  if (budget.work < 0) return true;
  const pi = prefixFunction(secret);
  const reach = new Uint8Array(n + 1); // reach[i]: secret.slice(0, i) is the end of a fragment, then whole fragments
  const tail = new Uint8Array(n + 1); // tail[i]: secret.slice(i) is the start of a fragment
  const whole: string[] = [];
  for (const piece of fragments) {
    // Charged before the work: prefixFunction(piece) and the two linear searches.
    budget.work -= 4 * piece.length + 2 * n;
    if (budget.work < 0) return true;
    const ending = overlaps(piece, secret, pi);
    if (ending.contains) return true;
    for (const k of ending.lengths) {
      reach[k] = 1;
    }
    // An end of the secret that starts the piece is at most piece.length long: only that end is scanned
    // (linear in the piece, not in the secret); whether the piece occurs in the secret is the native search.
    const starting = overlaps(piece.length < n ? secret.slice(n - piece.length) : secret, piece);
    for (const k of starting.lengths) {
      tail[n - k] = 1;
    }
    if (piece.length < n && secret.includes(piece)) whole.push(piece);
  }
  for (let i = 1; i <= n; i += 1) {
    if (!reach[i]) continue;
    if (i === n || tail[i]) return true;
    for (const piece of whole) {
      if (i + piece.length > n) continue;
      budget.work -= piece.length;
      if (budget.work < 0) return true;
      if (secret.startsWith(piece, i)) reach[i + piece.length] = 1;
    }
  }
  return false;
}

/** The secret strings of a credential set (one implementation, shared with git-markdown). */
export { constituentSecrets };

/**
 * Whether `text` contains one of `secrets`: raw, escape-, reference- and percent-decoded,
 * whitespace-stripped, or as a key skeleton (inline HTML removed).
 */
export function textLeaks(text: string, secrets: readonly string[]) {
  const decoded = decodeEscapes(text);
  // Inline HTML (tags, comments) is not text a reader sees: removed before the skeleton comparison.
  const bare = skeleton(withoutHtml(decoded));
  const compact = noSpace(decoded);
  return secrets.some((secret) => {
    if (text.includes(secret) || decoded.includes(secret) || compact.includes(noSpace(secret))) return true;
    const core = skeleton(secret);
    return core.length >= SKELETON_MIN && bare.includes(core);
  });
}

/** Whether a secret occurs in the page's YAML values or attribute values (URLs, titles, HTML). */
function inYamlOrAttributes(view: ReaderView, needle: string, yamlStream: string, decodedYaml: string) {
  return (
    yamlStream.includes(needle) ||
    decodedYaml.includes(needle) ||
    view.attributes.some((a) => a.includes(needle) || decodeEscapes(a).includes(needle))
  );
}

/**
 * textLeaks() plus what a reader of the rendered page gets back (readerView: the engine's parser,
 * whitespace removed): every secret is searched in the visible text stream, in the page's
 * fragments in any order (assembledFrom), in each URL, title and HTML value, and in the decoded
 * YAML values (front matter, component fences), which are checked the same way once more as
 * Markdown. `budget` is spent by assembledFrom (shared with the YAML values); a caller reads what
 * is left. No secrets: false, nothing parsed or spent. `depth`: 1 inside a YAML value read as
 * Markdown; `parsed`: readerView(markdown), when already parsed.
 */
export function markdownLeaks(
  markdown: string,
  secrets: readonly string[],
  budget: { work: number } = { work: SCAN_WORK },
  depth = 0,
  parsed: ReaderView | undefined = undefined,
): boolean {
  if (secrets.length === 0) return false;
  // The raw check first: a literal secret is refused before any parsing.
  if (textLeaks(markdown, secrets)) return true;
  const view = parsed ?? readerView(markdown);
  const decodedVisible = decodeEscapes(view.visible);
  const yamlStream = noSpace(view.yaml.join(''));
  const decodedYaml = decodeEscapes(yamlStream);
  const found = secrets.some((secret) => {
    const needle = noSpace(secret);
    if (
      view.visible.includes(needle) ||
      decodedVisible.includes(needle) ||
      assembledFrom(needle, view.fragments, budget)
    )
      return true;
    return inYamlOrAttributes(view, needle, yamlStream, decodedYaml);
  });
  if (found) return true;
  // A decoded YAML value can itself be Markdown (component Markdown fields): checked the same way, once.
  return depth === 0 && view.yaml.some((value) => markdownLeaks(value, secrets, budget, 1, view.inner.get(value)));
}
