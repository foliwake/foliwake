// Component loader (content-components.md §8.3, HTML contract 1).
//
// Finds every [data-component] root, loads only the assets that
// components/components.json declares, calls each module's default
// `init(root)` once per root and marks the root with
// data-component-status="loading" | "ready" | "error".
//
// Failure codes (logged as console.error('[components]', code, name, root, error)):
//   LOADER_DESCRIPTOR_FAILED  components.json could not be fetched or is not a valid descriptor
//   LOADER_CONTRACT_MISMATCH  descriptor htmlContract differs from <html data-html-contract>
//   LOADER_UNKNOWN_COMPONENT  the root's name is not declared in the descriptor
//   LOADER_CSS_FAILED         the component stylesheet fired an `error` event
//   LOADER_JS_FAILED          import() of the component module rejected (404, syntax error, ...)
//   LOADER_INIT_INVALID       the module has no default export function
//   LOADER_INIT_FAILED        init(root) threw synchronously or returned a rejected Promise
//
// In <html data-env="local|preview"> each failed root also gets a visible
// notice immediately before it. In "live" failures go to the console only.
// The loader never removes or hides authored content and exports nothing.

const codeBase = new URL('../', import.meta.url);
const descriptorUrl = new URL('components/components.json', codeBase);
const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

const initialized = new WeakSet();
const cssPromises = new Map();
const modulePromises = new Map();

function assetUrl(name, ext) {
  return new URL(`components/${name}/${name}.${ext}`, codeBase);
}

function showNotices() {
  const env = document.documentElement.dataset.env;
  return env === 'local' || env === 'preview';
}

function fail(root, name, code, error) {
  console.error('[components]', code, name, root, error);
  root.setAttribute('data-component-status', 'error');
  if (!showNotices()) return;
  const previous = root.previousElementSibling;
  if (previous && previous.matches('p[data-component-error]')) return; // one notice per root
  const notice = document.createElement('p');
  notice.className = 'component-error';
  notice.setAttribute('role', 'alert');
  notice.setAttribute('data-component-error', name);
  notice.style.outline = '2px solid #b00020';
  notice.style.outlineOffset = '2px';
  notice.textContent = `Component "${name}" failed (${code}). See the browser console.`;
  root.before(notice);
}

class LoaderError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
  }
}

function loadCss(name) {
  if (!cssPromises.has(name)) {
    const promise = new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('data-component-css', name);
      link.addEventListener('load', () => resolve(), { once: true });
      link.addEventListener('error', () => {
        reject(new LoaderError('LOADER_CSS_FAILED', `Stylesheet for "${name}" failed to load.`));
      }, { once: true });
      link.href = assetUrl(name, 'css').href;
      document.head.append(link);
    });
    promise.catch(() => {}); // handled per root
    cssPromises.set(name, promise);
  }
  return cssPromises.get(name);
}

function loadModule(name) {
  if (!modulePromises.has(name)) {
    const promise = import(assetUrl(name, 'js').href).then(
      (module) => {
        if (typeof module.default !== 'function') {
          throw new LoaderError('LOADER_INIT_INVALID', `Module for "${name}" has no default export function.`);
        }
        return module.default;
      },
      (error) => {
        throw new LoaderError('LOADER_JS_FAILED', `Module for "${name}" failed to load.`, error);
      },
    );
    promise.catch(() => {});
    modulePromises.set(name, promise);
  }
  return modulePromises.get(name);
}

async function fetchDescriptor() {
  let descriptor;
  try {
    const response = await fetch(descriptorUrl);
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    descriptor = await response.json();
  } catch (error) {
    throw new LoaderError('LOADER_DESCRIPTOR_FAILED', 'Component descriptor could not be loaded.', error);
  }
  const valid = descriptor !== null && typeof descriptor === 'object'
    && descriptor.components !== null && typeof descriptor.components === 'object'
    && !Array.isArray(descriptor.components);
  if (!valid) {
    throw new LoaderError('LOADER_DESCRIPTOR_FAILED', 'Component descriptor is not valid.');
  }
  if (String(descriptor.htmlContract) !== document.documentElement.dataset.htmlContract) {
    throw new LoaderError(
      'LOADER_CONTRACT_MISMATCH',
      `Descriptor htmlContract ${descriptor.htmlContract} does not match page contract ${document.documentElement.dataset.htmlContract}.`,
    );
  }
  return descriptor;
}

function errorCode(error) {
  return error instanceof LoaderError ? error.code : 'LOADER_INIT_FAILED';
}

// One root: init (if JS) and CSS are tracked independently; the root is
// "ready" only when both succeeded, "error" as soon as either fails.
async function processRoot(root, name, entry) {
  const css = entry.css === true ? loadCss(name) : Promise.resolve();
  const js = entry.js === true
    ? loadModule(name).then((init) => Promise.resolve().then(() => init(root)).catch((error) => {
      throw error instanceof LoaderError ? error : new LoaderError('LOADER_INIT_FAILED', `init failed for "${name}".`, error);
    }))
    : Promise.resolve();

  let failed = false;
  const report = (error) => {
    failed = true;
    fail(root, name, errorCode(error), error instanceof LoaderError && error.cause !== undefined ? error.cause : error);
  };
  await Promise.allSettled([css.catch(report), js.catch(report)]);
  if (!failed) root.setAttribute('data-component-status', 'ready');
}

function collectRoots() {
  const roots = [];
  for (const root of document.querySelectorAll('[data-component]')) {
    if (initialized.has(root) || root.hasAttribute('data-component-status')) continue;
    initialized.add(root);
    root.setAttribute('data-component-status', 'loading');
    roots.push(root);
  }
  return roots;
}

async function run() {
  // Collect and mark synchronously, so a second copy of the loader (even at a
  // different URL) sees the status attribute and skips these roots.
  const roots = collectRoots();
  if (roots.length === 0) return;

  let descriptor;
  try {
    descriptor = await fetchDescriptor();
  } catch (error) {
    for (const root of roots) fail(root, root.dataset.component, error.code, error.cause ?? error);
    return;
  }

  const byName = new Map();
  for (const root of roots) {
    const name = root.dataset.component;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(root);
  }

  const work = [];
  for (const [name, nameRoots] of byName) {
    const declared = NAME_PATTERN.test(name) && Object.hasOwn(descriptor.components, name);
    const entry = declared ? descriptor.components[name] : null;
    if (!entry || typeof entry !== 'object') {
      const error = new LoaderError('LOADER_UNKNOWN_COMPONENT', `Component "${name}" is not declared in components.json.`);
      for (const root of nameRoots) fail(root, name, error.code, error);
      continue;
    }
    for (const root of nameRoots) work.push(processRoot(root, name, entry));
  }
  await Promise.allSettled(work);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { run(); }, { once: true });
} else {
  run();
}
