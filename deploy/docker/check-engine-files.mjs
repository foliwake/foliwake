// Build-time check of the image (deploy/docker/Dockerfile, runtime stage): every file the engine
// gives to site code is where the engine reads it. Code releases add the block kit and lit-html
// (withEngineFiles), so without them every code release on the image fails, including release 1
// of sites.create. The list comes from the engine's own module, not from here.
// Usage: node check-engine-files.mjs [<path of dist/blocks/site-kit.js>]   (default: /app/dist/…)
import { pathToFileURL } from 'node:url';

const modulePath = process.argv[2] ?? '/app/dist/blocks/site-kit.js';
const kit = await import(pathToFileURL(modulePath).href);

const missing = [];
for (const name of Object.keys(kit.ENGINE_FILES)) {
  try {
    kit.engineFileBytes(name);
  } catch (error) {
    missing.push(`${name} (${error.code ?? error.message})`);
  }
}

// What a code release does: every release gets the kit and lit-html.
let released = null;
try {
  released = kit.withEngineFiles(new Map([['scripts/check.js', Buffer.from("import '@foliwake/block-kit';")]]));
} catch (error) {
  missing.push(`a code release's engine files (${error.code ?? error.message})`);
}
if (released) {
  for (const name of [kit.BLOCK_KIT_FILE, kit.LIT_HTML_FILE]) {
    if (!released.has(`${kit.ENGINE_PREFIX}/${name}`)) missing.push(`${kit.ENGINE_PREFIX}/${name} in a code release`);
  }
}

if (missing.length) {
  console.error(`Engine files for site code are missing under ${kit.SITE_KIT_DIR}:`);
  for (const line of missing) console.error(`  ${line}`);
  console.error('Copy site-kit/ into the runtime stage, and keep it out of .dockerignore.');
  process.exit(1);
}
console.log(`Engine files present in ${kit.SITE_KIT_DIR}: ${Object.keys(kit.ENGINE_FILES).join(', ')}`);
