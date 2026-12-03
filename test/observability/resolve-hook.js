// A module-resolution recorder for a child process (`node --import <hook>`): every URL the process
// resolves is written to `output` (JSON) when it exits. For the tests that nothing of OpenTelemetry
// is loaded without its environment.
import { writeFile } from 'node:fs/promises';

/** Writes the hook to `file`; it records into `output`. */
export async function writeResolveHook(file, output) {
  const source = [
    "import { writeFileSync } from 'node:fs';",
    "import { registerHooks } from 'node:module';",
    '',
    'const urls = [];',
    'registerHooks({',
    '  resolve(specifier, context, next) {',
    '    const resolved = next(specifier, context);',
    '    urls.push(resolved.url);',
    '    return resolved;',
    '  },',
    '});',
    `process.on('exit', () => writeFileSync(${JSON.stringify(output)}, JSON.stringify(urls)));`,
    '',
  ];
  await writeFile(file, source.join('\n'));
}

/**
 * The OpenTelemetry modules among `urls`: files of an @opentelemetry package (not merely a pnpm folder
 * whose name mentions one, such as better-auth's), and the engine's own otel/span-layer.
 */
export const openTelemetryModules = (urls) => urls.filter((url) => /\/node_modules\/@opentelemetry\/|\/observability\/(?:otel|span-layer)\.js$/.test(url));
