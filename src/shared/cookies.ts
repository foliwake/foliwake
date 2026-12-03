// Cookie names and values that a sibling host cannot plant or hide. Any host under the same domain
// (a site at x.live.<domain>) may set a cookie with `Domain=<domain>` that reaches this host too. A
// `__Host-` cookie is one the browser accepts only as Secure, Path=/ and without Domain, so only this
// host can set it. Plain http (local development) cannot have it: there the plain name stays, and
// readers look at every cookie of that name, so a planted one hides nothing.

/** The cookie name for this server: `__Host-<name>` when it is served over https. */
export const hostCookieName = (name: string, secure: boolean): string => (secure ? `__Host-${name}` : name);

/** Every value of the cookie `name` in a Cookie header, in the order the browser sent them. */
export function cookieValues(header: string | undefined, name: string): string[] {
  const values: string[] = [];
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) values.push(part.slice(at + 1).trim());
  }
  return values;
}
