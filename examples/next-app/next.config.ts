import { withFoliwake } from '@foliwake/next/config';

// withFoliwake: validates foliwake.remote.json (or FOLIWAKE_REMOTE) at build time, makes it available to
// server code only, transpiles @foliwake/next (its 'use cache' read) and adds the CSP header (strategy A).
export default withFoliwake(
  { cacheComponents: true, distDir: process.env.EXAMPLE_DIST_DIR || '.next' },
  { csp: { reportUri: '/csp-report' } },
);
