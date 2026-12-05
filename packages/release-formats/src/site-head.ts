// Site head settings: the icon, theme colour and social preview defaults every page of a site gets
// (site.yaml `head`, next to `head.fields`). Files are site code, so they change with a code release.
//
//   head:
//     icon: styles/icons/favicon.svg                       # <link rel="icon">, .svg or .png
//     appleTouchIcon: styles/icons/apple-touch-icon.png    # <link rel="apple-touch-icon">, .png
//     themeColor: "#1f6feb"                                # or { light: "#ffffff", dark: "#0d1117" }
//     siteName: Foliwake                                   # og:site_name
//     image: styles/social.png                             # og:image of a page without its own `image`
//
// Only the rules and the parsing are here (shared with @foliwake/site-check); head-tags.ts writes the tags.
import { describeNode, isMap, isPair, isScalar } from './yaml.js';

/** The keys of `head` besides `fields`, in the order the reference lists them. */
export const HEAD_SETTING_KEYS = ['icon', 'appleTouchIcon', 'themeColor', 'siteName', 'image'] as const;
export type HeadSettingKey = (typeof HEAD_SETTING_KEYS)[number];

/** A colour per colour scheme; a scheme without one gets no theme-color. */
export interface ThemeColors {
  light?: string;
  dark?: string;
}

/** site.yaml `head` without `fields`, and the shell's `head`: only the keys the file writes. */
export interface SiteHead {
  icon?: string;
  appleTouchIcon?: string;
  themeColor?: string | ThemeColors;
  siteName?: string;
  image?: string;
}

/** The file types each file key accepts. */
export const HEAD_FILE_TYPES: Readonly<Record<'icon' | 'appleTouchIcon' | 'image', readonly string[]>> = Object.freeze({
  icon: ['.svg', '.png'],
  appleTouchIcon: ['.png'],
  image: ['.png', '.jpg', '.jpeg'],
});

export const SITE_HEAD_LIMITS = Object.freeze({ pathLength: 200, siteNameLength: 100 });

const THEME_SCHEMES = ['light', 'dark'] as const;
// The code folders a page can load files from (git.ts CODE_ROOTS that are served as /code/<cd>/…).
const SERVED_CODE_ROOTS = ['components', 'scripts', 'styles', 'templates'];
const CODE_FILE_PATH = /^[a-z]+(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
// C0 and C1 control characters, DEL included: a site name is one line of plain text.
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;

/** Reports one problem of `node` at the dotted `field` (`head.icon`). */
export type HeadReport = (node: unknown, field: string, message: string) => void;
type Pair = { key: unknown; value: unknown };

const scalarOf = (node: unknown): unknown => (isScalar(node) ? node.value : undefined);

/** Why `value` cannot name a head file with one of `types` (null: it can): a served site code file path. */
export function headFileProblem(value: unknown, types: readonly string[]): string | null {
  const rule = `must be a file of the site code such as styles/icons/favicon${types[0]}`;
  if (typeof value !== 'string' || value.length > SITE_HEAD_LIMITS.pathLength) return rule;
  if (!CODE_FILE_PATH.test(value) || !SERVED_CODE_ROOTS.includes(value.split('/')[0])) {
    return `${rule} (under ${SERVED_CODE_ROOTS.map((root) => `${root}/`).join(', ')})`;
  }
  const isType = types.some((type) => value.endsWith(type));
  return isType ? null : `must be a ${types.join(', ')} file`;
}

/** Why `value` cannot be a theme colour (null: it can): a hex colour such as #1f6feb. */
export function themeColorProblem(value: unknown): string | null {
  return typeof value === 'string' && HEX_COLOR.test(value) ? null : 'must be a hex colour such as "#1f6feb"';
}

/** Why `value` cannot be the site name (null: it can): one line of text. */
export function siteNameProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '' || CONTROL.test(value)) return 'must be one line of text';
  const tooLong = value.length > SITE_HEAD_LIMITS.siteNameLength;
  return tooLong ? `has ${value.length} characters; at most ${SITE_HEAD_LIMITS.siteNameLength}` : null;
}

// A scalar checked by `problem`; reported (and left out) when it fails.
function readScalar(pair: Pair, field: string, problem: (value: unknown) => string | null, report: HeadReport) {
  const value = scalarOf(pair.value);
  const found = problem(value);
  if (found === null) return value as string;
  report(pair.value ?? pair.key, field, `${JSON.stringify(value ?? null)} ${found}`);
  return undefined;
}

function readSchemeColors(map: { items: unknown[] }, report: HeadReport): ThemeColors | undefined {
  const colors: ThemeColors = {};
  for (const item of map.items) {
    if (!isPair(item)) continue;
    const scheme = scalarOf(item.key);
    const known = THEME_SCHEMES.find((name) => name === scheme);
    if (known === undefined) {
      report(item.key, 'head.themeColor', `unknown key ${JSON.stringify(scheme ?? null)}; allowed: light, dark`);
      continue;
    }
    const color = readScalar(item, `head.themeColor.${known}`, themeColorProblem, report);
    if (color !== undefined) colors[known] = color;
  }
  if (Object.keys(colors).length === 0) report(map, 'head.themeColor', 'names no colour; give `light`, `dark` or both');
  return Object.keys(colors).length > 0 ? colors : undefined;
}

function readThemeColor(pair: Pair, report: HeadReport): string | ThemeColors | undefined {
  if (isMap(pair.value)) return readSchemeColors(pair.value, report);
  if (isScalar(pair.value)) return readScalar(pair, 'head.themeColor', themeColorProblem, report);
  const found = describeNode(pair.value);
  report(
    pair.value ?? pair.key,
    'head.themeColor',
    `must be a hex colour or a mapping of light and dark, found ${found}`,
  );
  return undefined;
}

function readSetting(key: HeadSettingKey, pair: Pair, report: HeadReport): SiteHead[HeadSettingKey] {
  const field = `head.${key}`;
  if (key === 'themeColor') return readThemeColor(pair, report);
  if (key === 'siteName') return readScalar(pair, field, siteNameProblem, report);
  return readScalar(pair, field, (value) => headFileProblem(value, HEAD_FILE_TYPES[key]), report);
}

/**
 * The head settings among the known pairs of `head` (by key); null when it has none, so a site without them
 * keeps its shell. Every problem goes to `report`.
 */
export function readHeadSettings(pairs: ReadonlyMap<string, Pair>, report: HeadReport): SiteHead | null {
  const head: Record<string, unknown> = {};
  for (const key of HEAD_SETTING_KEYS) {
    const pair = pairs.get(key);
    const value = pair === undefined ? undefined : readSetting(key, pair, report);
    if (value !== undefined) head[key] = value;
  }
  return Object.keys(head).length > 0 ? (head as SiteHead) : null;
}

/**
 * The file /favicon.ico redirects to: a PNG when the site has one (`icon`, else `appleTouchIcon`), since some
 * clients that ask for /favicon.ico read no SVG; else the SVG `icon`. Null without an icon.
 */
export function faviconFile(head: SiteHead | null | undefined): string | null {
  if (head?.icon?.endsWith('.png')) return head.icon;
  return head?.appleTouchIcon ?? head?.icon ?? null;
}

/** The site code files the settings name, so the code release can be checked to have them. */
export function headFiles(head: SiteHead | null | undefined): Array<{ key: string; file: string }> {
  const keys = ['icon', 'appleTouchIcon', 'image'] as const;
  return keys.flatMap((key) => (head?.[key] === undefined ? [] : [{ key, file: head[key] as string }]));
}
