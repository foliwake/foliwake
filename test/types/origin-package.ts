// The declarations of @foliwake/origin resolve through the package exports and describe the same
// functions and classes as the old src/origin paths.
import { createOrigin, createSitesOrigin, type OriginOptions, readGrants } from '@foliwake/origin/server';
import { createReadBroker } from '@foliwake/origin/read-broker';
import { createServiceTokenVerifier } from '@foliwake/origin/service-token';

import * as oldServer from '../../src/origin/server.js';
import * as oldBroker from '../../src/origin/read-broker.js';
import * as oldServiceToken from '../../src/origin/service-token.js';

export const sameCreateOrigin: typeof createOrigin = oldServer.createOrigin;
export const sameCreateSitesOrigin: typeof createSitesOrigin = oldServer.createSitesOrigin;
export const sameReadGrants: typeof readGrants = oldServer.readGrants;
export const sameBroker: typeof createReadBroker = oldBroker.createReadBroker;
export const sameVerifier: typeof createServiceTokenVerifier = oldServiceToken.createServiceTokenVerifier;
export type SameOptions = OriginOptions extends oldServer.OriginOptions ? true : never;
