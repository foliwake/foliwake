// The import map of a page: blocks import the block-kit as the bare specifier `@foliwake/block-kit`
// (`import { defineBlock, html } from '@foliwake/block-kit'`), and every page the engine composes maps it to the kit of
// its own code release, `<codeBase>_foliwake/block-kit.js` (the engine adds the kit to every release). The
// map is an inline script before the page's module scripts; a page with a Content-Security-Policy allows it
// by the SHA-256 of `importMapText` (src/history/origin.ts).

/** The bare specifier blocks import the kit with. */
export const KIT_SPECIFIER = '@foliwake/block-kit';
/** Where a code release holds the kit, relative to its root. */
export const KIT_RELEASE_PATH = '_foliwake/block-kit.js';

/** The text of the map for a code release at `codeBase` (a path ending with "/"); `<` is escaped, so it cannot end the script. */
export function importMapText(codeBase: string): string {
  return JSON.stringify({ imports: { [KIT_SPECIFIER]: `${codeBase}${KIT_RELEASE_PATH}` } }).replaceAll('<', '\\u003c');
}

/** The `<script type="importmap">` element of a code release at `codeBase`. */
export function importMapScript(codeBase: string): string {
  return `<script type="importmap">${importMapText(codeBase)}</script>`;
}
