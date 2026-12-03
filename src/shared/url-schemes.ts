// URLs in free text (`https://…`, `git+ssh://…`) for the redaction rules, found in linear time.
//
// The plain pattern `\b[a-z][a-z0-9+.-]*://` is quadratic on text such as `a.a.a.a…`: the engine
// retries the scheme characters from every word boundary inside the run. SCHEME starts only where a run
// of scheme characters starts, checks once that `://` follows the run, and takes the scheme from the
// first letter at a word boundary in it, which is where the plain pattern matched; `lead` holds the
// characters of the run before it. A pattern built on SCHEME must not fail after it (the rest is
// optional or always matches), or the engine would try the run again from its next word boundary.
const SCHEME =
  String.raw`(?<![a-z0-9+.-])(?=[a-z0-9+.-]*:\/\/)` +
  String.raw`(?<lead>[a-z0-9+.-]*?)(?<scheme>\b[a-z][a-z0-9+.-]*:\/\/)`;

interface SchemeGroups {
  lead: string;
  scheme: string;
  userinfo?: string;
}

/**
 * A function that replaces the user-info of every URL (`scheme://user:secret@`) with `mask`.
 * `userinfo` is the character class of user-info characters, e.g. `[^/\s@]`.
 */
export function userinfoMasker(userinfo: string, mask: string): (text: string) => string {
  const pattern = new RegExp(`${SCHEME}(?<userinfo>${userinfo}+@)?`, 'gi');
  return (text) =>
    text.replace(pattern, (match: string, ...rest: unknown[]) => {
      const groups = rest.at(-1) as SchemeGroups;
      return groups.userinfo === undefined ? match : `${groups.lead}${groups.scheme}${mask}`;
    });
}

// A URL as the core path rule keeps it: the scheme, then everything up to a blank, quote, bracket or `<>`.
const ANY_URL = new RegExp(`${SCHEME}[^\\s"'\`()<>]*`, 'gi');

/** `text` split around its URLs: the items at odd positions are the URLs (as `split` with a captured URL). */
export function splitAtUrls(text: string): string[] {
  const parts: string[] = [];
  let last = 0;
  for (const match of text.matchAll(ANY_URL)) {
    const start = match.index + (match.groups?.lead.length ?? 0);
    const end = match.index + match[0].length;
    parts.push(text.slice(last, start), text.slice(start, end));
    last = end;
  }
  parts.push(text.slice(last));
  return parts;
}
