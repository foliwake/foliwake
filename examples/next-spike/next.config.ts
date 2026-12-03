import type { NextConfig } from 'next';
const config: NextConfig = { cacheComponents: true, transpilePackages: ['spike-pkg'] };
export default config;
