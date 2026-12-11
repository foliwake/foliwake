// The naming rules the drupal plugin shares between its settings check and its sessions:
// Drupal language codes, URL prefixes, page paths (content contract §2.3) and the routes a
// page may never use.

/** Drupal language code (also a valid BCP 47 tag for the page `lang`). */
export const LANGCODE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/;

/** One URL path segment of a language prefix ('' = no prefix). */
export const PREFIX = /^([a-z0-9]+(-[a-z0-9]+)*)?$/;

/** A normalized page path (content contract §2.3), not the root. */
export const PAGE_PATH = /^(\/[a-z0-9]+([-_][a-z0-9]+)*)+$/;

/** The rule of PAGE_PATH in words, for messages. */
export const PAGE_PATH_RULE = 'lower-case letters and digits, joined by single - or _, per segment';

/** Engine routes no page may use. */
export const RESERVED = ['/media', '/components', '/scripts', '/styles', '/_dev', '/code', '/_preview'];

/** ASCII control characters. */
export const CONTROL = /[\u0000-\u001f\u007f]/;

/** Whether `path` is a reserved route or lies below one. */
export const isReservedPath = (path: string): boolean => RESERVED.some((r) => path === r || path.startsWith(`${r}/`));
