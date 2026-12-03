#!/usr/bin/env node
// Compatibility launcher for `pnpm cache:up`: the setup script is
// compiled to dist/cdn/cache-setup.js and runs when imported.
import { loadEngine } from '../bootstrap/launch.js';

await loadEngine('cdn/cache-setup.js');
