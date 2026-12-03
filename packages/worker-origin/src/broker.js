// The read broker Worker: the only one holding the store credential. Delivery reaches it by service binding,
// and it has no public route. See packages/origin/src/read-broker.ts.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { WORKER_READ_LIMITS, createReadBroker } from '@foliwake/origin/read-broker';
import { createServiceTokenVerifier, parseServiceTokenKeys } from '@foliwake/origin/service-token';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

let broker;
function brokerOf(env) {
  broker ??= createReadBroker({
    store: createS3Store({
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      region: env.S3_REGION,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    }),
    site: env.SITE,
    verifyToken: createServiceTokenVerifier({
      issuer: env.TOKEN_ISSUER,
      keys: parseServiceTokenKeys(env.TOKEN_PUBLIC_JWK),
    }),
    limits: WORKER_READ_LIMITS,
  });
  return broker;
}

export default class ReadBrokerWorker extends WorkerEntrypoint {
  // No public route; a Worker must still have a handler.
  fetch() {
    return new Response('Not found', { status: 404 });
  }

  // The bytes as a stream, because a value returned over RPC is limited to 32 MiB, and so that the broker
  // holds none of them.
  read(key, grant) {
    return brokerOf(this.env).readStream(key, grant);
  }

  headAsset(key) {
    return brokerOf(this.env).headAsset(key);
  }

  openAsset(key, range) {
    return brokerOf(this.env).openAsset(key, range);
  }
}
