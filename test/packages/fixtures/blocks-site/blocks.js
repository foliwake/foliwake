// A foliwake-blocks/2 module for the engine's demo site (test/packages/next-app.test.js): what a site's
// `scripts/blocks.js` exports. It mounts the demo components (`init(root)` default exports) inside a container,
// adds their stylesheets, and emits `demo:*` events (the core `ready` and the demo's own `select`). It imports the release's
// block-kit as `@foliwake/block-kit` (the import map that @foliwake/next renders with the page). Relative imports (static and dynamic) exercise the proxy.
import { version as kitVersion } from '@foliwake/block-kit';
import { emit, keyOf } from './blocks-kit.js';

export const BLOCKS_CONTRACT = Object.freeze({ major: 2, minor: 0, eventPrefix: 'demo' });
const base = new URL('../', import.meta.url);
const release = /\/(cd_[0-9a-f]+|local)\//.exec(base.pathname)?.[1] ?? 'local';
const KNOWN = new Set(['accordion', 'question']);

function stylesheet(name, doc) {
  const href = new URL(`components/${name}/${name}.css`, base).href;
  if ([...doc.querySelectorAll('link[rel="stylesheet"][data-component-css]')].some((l) => l.href === href)) return;
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.componentCss = name;
  link.dataset.codeRelease = release;
  doc.head.append(link);
}

export function mountBlocks(container, host) {
  // The engine's block-kit of this release, through the page's import map (`@foliwake/block-kit`).
  container.setAttribute('data-block-kit', kitVersion);
  const roots = [...container.querySelectorAll('[data-component]')];
  const controller = new AbortController();
  const ready = Promise.all(roots.map(async (root, i) => {
    const name = root.dataset.component;
    const key = host?.keyOf?.(root) || keyOf(root, i);
    if (!KNOWN.has(name)) return { name, key, status: 'ready' };
    try {
      stylesheet(name, container.ownerDocument);
      const mod = await import(new URL(`components/${name}/${name}.js`, base).href);
      if (controller.signal.aborted) return { name, key, status: 'disposed' };
      mod.default(root, host);
      root.setAttribute('data-component-status', 'ready');
      root.addEventListener('click', () => emit(root, 'select', { key, block: name, selected: [] }), { signal: controller.signal });
      emit(root, 'ready', { key, block: name, contract: 2 });
      return { name, key, status: 'ready' };
    } catch (error) {
      root.setAttribute('data-component-status', 'error');
      return { name, key, status: 'error', code: 'LOADER_JS_FAILED' };
    }
  }));
  return { ready, dispose: () => controller.abort() };
}
