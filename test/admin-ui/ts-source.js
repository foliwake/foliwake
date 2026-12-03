// Imports a pure admin-ui module (.ts, no React) in node. The dashboard is bundled by Vite, so its own
// imports name no extension and may use the `@/` alias for admin-ui/src; a resolve hook adds both for
// modules under admin-ui/src. Node strips the types itself. Usage:
//   const { statusParts } = await importSource('screens/sources/source-status.ts');
import { register } from 'node:module';

register(new URL('./ts-source-hooks.js', import.meta.url));

/** The module at `file`, relative to admin-ui/src. */
export function importSource(file) {
  return import(new URL(`../../admin-ui/src/${file}`, import.meta.url).href);
}
