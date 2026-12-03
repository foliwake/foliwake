// The reference scan of a code release (contract §3.2): imports of its scripts
// and url()/@import of its stylesheets must be relative and stay inside the
// release (moved out of code.ts). The one bare specifier allowed is `@foliwake/block-kit` in
// scripts: the release's block-kit, which every page maps with an import map.
import path from 'node:path';

import { KIT_RELEASE_PATH, KIT_SPECIFIER } from '@foliwake/release-formats/import-map';

// Static specifier scan: good enough for plain ES modules and CSS without a parser.
const JS_SPECIFIERS = [
  /\bimport\s+(?:[\w*{}\s,$]+\s+from\s+)?["']([^"']+)["']/g,
  /\bexport\s+(?:\*|\{[^}]*\})\s*(?:as\s+\w+\s+)?from\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
];
const CSS_REFERENCES = [/url\(\s*(["']?)([^"')]+)\1\s*\)/g, /@import\s+["']([^"']+)["']/g];
// Template-literal dynamic imports and `new URL(…, import.meta.url)`.
// A literal without `${…}` is checked like a quoted specifier; an interpolated
// one only by its static prefix (absolute or other-origin prefixes are
// refused). Fully computed specifiers — like the loader's own
// `import(assetUrl(…).href)` — are not checked: the scan is a guard against
// mistakes in trusted code, not a sandbox.
const TEMPLATE_IMPORT = /\bimport\s*\(\s*`([^`]*)`\s*\)/g;
const META_URL = /\bnew\s+URL\s*\(\s*(["'`])([^"'`]*)\1\s*,\s*import\.meta\.url\s*\)/g;
const ABSOLUTE = /^(?:\/|[a-z][a-z0-9+.-]*:)/i;

// "", ".", "..", "x/", "x/.." name directories (`new URL('.', import.meta.url)`).
const isDirectoryReference = (spec: string): boolean => spec === '' || spec.endsWith('/') || /(^|\/)\.\.?$/.test(spec);

// Release-relative paths present in the release (only `has` is used).
type ReleaseFiles = ReadonlyMap<string, Buffer>;

function staticPrefix(template: string): string | null {
  const at = template.indexOf('${');
  return at === -1 ? null : template.slice(0, at);
}

function checkTemplateImport(file: string, template: string, files: ReleaseFiles, problems: string[]): void {
  const prefix = staticPrefix(template);
  if (prefix === null) return checkReference(file, template, files, problems);
  if (prefix === '') return; // fully computed: not checked
  if (ABSOLUTE.test(prefix) || !(prefix.startsWith('./') || prefix.startsWith('../'))) {
    problems.push(`${file}: dynamic import \`${template}\` is not relative (bare, absolute or other-origin references are not allowed)`);
    return;
  }
  // The directory part of the static prefix must stay inside the release.
  const directory = prefix.slice(0, prefix.lastIndexOf('/') + 1);
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), directory));
  if (resolved === '..' || resolved.startsWith('../')) problems.push(`${file}: dynamic import \`${template}\` escapes the release directory`);
}

// URL semantics: "x/y" and "./x/y" are both relative to the module; "../" may
// name the release root (directory references end with "/").
function checkMetaUrl(file: string, specifier: string, files: ReleaseFiles, problems: string[]): void {
  const prefix = staticPrefix(specifier);
  const target = prefix ?? specifier;
  if (ABSOLUTE.test(target)) {
    problems.push(`${file}: new URL("${specifier}", import.meta.url) is not relative (absolute or other-origin references are not allowed)`);
    return;
  }
  const clean = target.replace(/[?#].*$/, '');
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), clean || '.'));
  if (resolved === '..' || resolved.startsWith('../')) {
    problems.push(`${file}: new URL("${specifier}", import.meta.url) escapes the release directory`);
  } else if (prefix === null && !isDirectoryReference(clean) && !files.has(resolved)) {
    problems.push(`${file}: new URL("${specifier}", import.meta.url) resolves to ${resolved}, which is not in the release`);
  }
}

function checkReference(file: string, specifier: string, files: ReleaseFiles, problems: string[]): void {
  if (/^data:/i.test(specifier) || specifier.startsWith('#')) return;
  if (specifier === KIT_SPECIFIER && file.endsWith('.js')) {
    if (!files.has(KIT_RELEASE_PATH)) problems.push(`${file}: imports "${KIT_SPECIFIER}", but the release has no ${KIT_RELEASE_PATH}`);
    return;
  }
  if (!(specifier.startsWith('./') || specifier.startsWith('../'))) {
    problems.push(`${file}: reference "${specifier}" is not relative (bare, absolute or other-origin references are not allowed)`);
    return;
  }
  const clean = specifier.replace(/[?#].*$/, '');
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), clean));
  if (resolved.startsWith('../') || resolved === '..') {
    problems.push(`${file}: reference "${specifier}" escapes the release directory`);
  } else if (!files.has(resolved)) {
    problems.push(`${file}: reference "${specifier}" resolves to ${resolved}, which is not in the release`);
  }
}

/** Every relative reference of the release's scripts and stylesheets stays inside the release and names a file of it. */
export function checkCodeReferences(files: ReleaseFiles, problems: string[]): void {
  for (const [file, bytes] of files) {
    const text = bytes.toString('utf8');
    if (file.endsWith('.js')) {
      for (const pattern of JS_SPECIFIERS) for (const match of text.matchAll(pattern)) checkReference(file, match[1], files, problems);
      for (const match of text.matchAll(TEMPLATE_IMPORT)) checkTemplateImport(file, match[1], files, problems);
      for (const match of text.matchAll(META_URL)) checkMetaUrl(file, match[2], files, problems);
    } else if (file.endsWith('.css')) {
      for (const match of text.matchAll(CSS_REFERENCES[0])) checkReference(file, match[2].trim(), files, problems);
      for (const match of text.matchAll(CSS_REFERENCES[1])) checkReference(file, match[1], files, problems);
    }
  }
}
