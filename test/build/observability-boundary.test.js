// Observability plan, PR 1 and PR 3 (docs/operations/observability.md): logging and tracing libraries
// are used in one place only. No engine module outside src/observability/ and no library package
// (packages/*) imports LogTape (@logtape/*) or OpenTelemetry (@opentelemetry/*); everything else
// logs through src/observability (log(), withContext()), and a library reports counters through
// its own sink (@foliwake/versioned-repository/instrumentation), never through a logger.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import ts from 'typescript';

import { PROJECT_ROOT } from '../integration/helpers.js';

const SRC = path.join(PROJECT_ROOT, 'src');
const MODULE = path.join(SRC, 'observability') + path.sep;
const PACKAGES = path.join(PROJECT_ROOT, 'packages');
const RESERVED = /^@(?:logtape|opentelemetry)\//;

async function sources(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(file)));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) out.push(file);
  }
  return out;
}

// Every module specifier as TypeScript's parser sees it: static, type-only and side-effect imports,
// `export … from`, dynamic import() and require(); comments and strings are not imports.
const reserved = (text) =>
  ts
    .preProcessFile(text, true, true)
    .importedFiles.map((f) => f.fileName)
    .filter((spec) => RESERVED.test(spec));

test('the import scan sees every import form of both scopes and nothing else', () => {
  const text = [
    "import { getLogger } from '@logtape/logtape';",
    "import type { Span } from '@opentelemetry/api';",
    "export { redactByField } from '@logtape/redaction';",
    "const otel = await import('@opentelemetry/sdk-trace-base');",
    "const r = require('@logtape/logtape');",
    "import '@foliwake/versioned-repository/instrumentation';",
    "// import '@opentelemetry/api' in a comment",
    "const s = '@logtape/logtape';",
  ].join('\n');
  assert.deepEqual(reserved(text), ['@logtape/logtape', '@opentelemetry/api', '@logtape/redaction', '@opentelemetry/sdk-trace-base', '@logtape/logtape']);
});

test('only src/observability imports @logtape/* or @opentelemetry/*', async () => {
  const found = [];
  for (const file of await sources(SRC)) {
    if (file.startsWith(MODULE)) continue;
    for (const spec of reserved(await readFile(file, 'utf8'))) found.push(`${path.relative(PROJECT_ROOT, file)} → ${spec}`);
  }
  assert.deepEqual(found, []);
  assert.ok((await sources(MODULE)).length > 0, 'the module exists and is scanned around');
});

test('no library package imports or declares @logtape/* or @opentelemetry/*', async () => {
  const found = [];
  for (const entry of await readdir(PACKAGES, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(PACKAGES, entry.name);
    const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      for (const name of Object.keys(manifest[field] ?? {})) if (RESERVED.test(name)) found.push(`${entry.name}/package.json ${field} → ${name}`);
    }
    for (const file of await sources(dir)) {
      for (const spec of reserved(await readFile(file, 'utf8'))) found.push(`${path.relative(PROJECT_ROOT, file)} → ${spec}`);
    }
  }
  assert.deepEqual(found, []);
});

// PR 3: exactly these OpenTelemetry packages, exact versions; no sdk-node, no auto-instrumentation.
const OPENTELEMETRY = {
  '@opentelemetry/api': '1.9.0',
  '@opentelemetry/context-async-hooks': '2.12.0',
  '@opentelemetry/exporter-trace-otlp-http': '0.223.0',
  '@opentelemetry/resources': '2.12.0',
  '@opentelemetry/sdk-trace-base': '2.12.0',
};

test('OpenTelemetry: only the trace packages, pinned exactly; LogTape pinned', async () => {
  const manifest = JSON.parse(await readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const declared = Object.fromEntries(Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }).filter(([name]) => name.startsWith('@opentelemetry/')));
  assert.deepEqual(declared, OPENTELEMETRY);
  assert.equal(manifest.dependencies['@logtape/logtape'], '2.4.2');
  assert.equal(manifest.dependencies['@logtape/redaction'], '2.4.2');
});

test('inside src/observability, only otel.ts and span-layer.ts import OpenTelemetry at run time; the rest at most its types', async () => {
  const found = [];
  for (const file of await sources(MODULE)) {
    const text = await readFile(file, 'utf8');
    const runtime = ts
      .preProcessFile(text.replace(/^import type .*$/gm, ''), true, true)
      .importedFiles.map((f) => f.fileName)
      .filter((spec) => spec.startsWith('@opentelemetry/'));
    if (runtime.length > 0) found.push(path.basename(file));
  }
  assert.deepEqual(found.sort(), ['otel.ts', 'span-layer.ts']);
});

test('otel.ts is loaded only by export.ts, and only by a dynamic import', async () => {
  const importers = [];
  for (const file of await sources(SRC)) {
    const text = await readFile(file, 'utf8');
    if (/['"]\.{1,2}\/(?:observability\/)?(?:otel|span-layer)\.js['"]/.test(text)) importers.push(path.relative(SRC, file));
  }
  assert.deepEqual(importers.sort(), ['observability/export.ts', 'observability/otel.ts']);
  const exporter = await readFile(path.join(MODULE, 'export.ts'), 'utf8');
  assert.match(exporter, /await import\('\.\/otel\.js'\)/);
  assert.doesNotMatch(exporter, /^import [^(]*'\.\/otel\.js'/m);
});
