// Build step of the image (deploy/docker/Dockerfile, runtime stage): writes version.json, which build of the engine
// this is, from the build arguments ENGINE_*. The labels of the image have the same values. Without arguments it is
// a development build; arguments that do not make a valid identity fail the build. Whether they are true is not
// checked: they are what the builder says.
// Usage: node write-version.mjs [<engine folder>]   (default: /app)
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2] ?? '/app');
const { parseEngineBuild } = await import(pathToFileURL(path.join(root, 'dist/shared/engine-version.js')).href);

/** An argument that was not given is empty. */
const argument = (name) => process.env[name] || null;
/** Anything but digits stays as it is, for the check to refuse. */
const numberOf = (value) => (value !== null && /^\d+$/.test(value) ? Number(value) : value);

function releaseOf() {
  const number = argument('ENGINE_RELEASE');
  const position = argument('ENGINE_RELEASE_POSITION');
  return number === null && position === null ? null : { number, position: numberOf(position) };
}

const identity = {
  kind: argument('ENGINE_KIND') ?? 'development',
  commit: argument('ENGINE_COMMIT'),
  position: numberOf(argument('ENGINE_POSITION')),
  release: releaseOf(),
};
const text = `${JSON.stringify(identity)}\n`;
if (parseEngineBuild(text) === null) {
  console.error(`The build arguments ENGINE_* make no valid identity of the engine: ${text}`);
  process.exit(1);
}
writeFileSync(path.join(root, 'version.json'), text, { mode: 0o644 });
console.log(`version.json: ${text}`);
