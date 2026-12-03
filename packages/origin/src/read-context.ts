import { AsyncLocalStorage } from 'node:async_hooks';

import type { ReadGrant } from './read-broker.js';

/** The route a request is reading for (read-broker.ts); empty outside access-controlled requests. */
export const readGrants = new AsyncLocalStorage<ReadGrant>();
