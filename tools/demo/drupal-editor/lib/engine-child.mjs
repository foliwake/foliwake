// The REAL Foliwake integration server (src/integration, built dist) as its
// own process, so the demo can kill it mid-publish and restart it (TEST ONLY).
//
//   node engine-child.mjs <spec.json>
//
// spec: { projectFile, integration: <connections file JSON>, port, worker?, crash? }
// Secrets come from the environment the demo passes (never printed).
//
// `crash` (demo fault injection, scenario 6b; nothing in src/ changes):
//   "before-cas"  SIGKILL right after the publisher's precommit check passed
//                 (the command → intent association is written, the live CAS
//                 has not happened);
//   "after-cas"   SIGKILL right after the publisher returned a committed live
//                 CAS, before the worker records the outcome.
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { parseIntegrationConfig, startIntegration } = await import(`${REPO}/dist/integration/index.js`);
const { createSiteEngine } = await import(`${REPO}/dist/integration/engine.js`);
const { loadProjectConfig } = await import(`${REPO}/dist/sites/config.js`);

const spec = JSON.parse(await readFile(process.argv[2], 'utf8'));
const project = await loadProjectConfig({ file: spec.projectFile, env: process.env });
const config = parseIntegrationConfig(spec.integration, spec.projectFile);
const say = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

const crash = spec.crash ?? null;
const engineFor = crash
  ? async (site) => {
      const real = await createSiteEngine(site);
      return {
        ...real,
        async publish(request) {
          const precommit = async (ctx) => {
            await request.precommit(ctx);
            if (crash === 'before-cas') {
              say(`CRASH before-cas operation=${ctx.operationId}`);
              process.kill(process.pid, 'SIGKILL');
              await new Promise(() => {});
            }
          };
          const out = await real.publish({ ...request, precommit });
          if (crash === 'after-cas') {
            say(`CRASH after-cas operation=${out.result.operationId} state=${out.result.state}`);
            process.kill(process.pid, 'SIGKILL');
            await new Promise(() => {});
          }
          return out;
        },
      };
    }
  : undefined;

const service = await startIntegration({
  config,
  project,
  env: process.env,
  port: spec.port,
  worker: spec.worker ?? {},
  ...(engineFor ? { engineFor } : {}),
  log: (line) => say(`[engine] ${line}`),
});
say(`READY ${service.origin} pid=${process.pid}${crash ? ` crash=${crash}` : ''}`);
const stop = async () => {
  await service.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
