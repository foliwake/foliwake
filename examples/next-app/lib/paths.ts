// Foliwake page paths ↔ this app's URLs: the site's /questions is shown at /pages/questions.
export const toPagePath = (segments: string[] | undefined) => `/${(segments ?? []).join('/')}`;
export const appLink = (prefix: string) => (href: string) => `${prefix}${href === '/' ? '' : href}`;
