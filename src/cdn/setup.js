#!/usr/bin/env node
// Compatibility launcher for `pnpm cache:up`: the setup script is
// compiled to dist/cdn/cache-setup.js and runs when imported. Like the CLI, it takes
// the installation's default configuration when FOLIWAKE_CONFIG is absent.
import { loadEngine } from '../bootstrap/launch.js';

const { applyDefaultConfig } = await loadEngine('cli/default-config.js');
applyDefaultConfig();
await loadEngine('cdn/cache-setup.js');
