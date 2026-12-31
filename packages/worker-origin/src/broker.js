// The read broker Worker: the only one holding the store credential. Delivery reaches it by service binding,
// and it has no public route. See packages/origin/src/read-broker.ts.
import { PREFIX_SCHEMA, redirectVersion } from '@foliwake/release-formats/redirect-object';
import { compileGlob } from '@foliwake/release-formats/query';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { BROKER_CONTRACT, WORKER_READ_LIMITS, brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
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
    emergencyDeny: JSON.parse(env.EMERGENCY_DENY ?? '[]').map(compileGlob),
    limits: WORKER_READ_LIMITS,
  });
  return broker;
}

export default class ReadBrokerWorker extends WorkerEntrypoint {
  // No public route; a Worker must still have a handler.
  fetch() {
    return new Response('Not found', { status: 404 });
  }

  // The answer and its bytes as one stream (broker-frames.ts in @foliwake/origin): a value returned over RPC is
  // limited to 32 MiB, the broker holds none of the bytes, and delivery cancelling the stream aborts the read,
  // also one still waiting for the store. An AbortSignal cannot cross RPC; a stream's cancellation can.
  // `gate`: delivery's stream that says when it has admitted the body (broker-gate.ts): no body byte is read
  // from the store before then, however far RPC reads ahead. `contract` must be this broker's
  // (broker-entrypoint.ts): both Workers deploy from the same commit; a mismatch fails closed.
  readAnswer(contract, key, grant, gate) {
    return brokerEntrypoint(() => brokerOf(this.env)).readAnswer(contract, key, grant, gate);
  }

  redirectReady(contract, site, deny, formats) {
    if (site !== this.env.SITE || contract !== BROKER_CONTRACT) return false;
    const sameRules = JSON.stringify(JSON.parse(deny)) === JSON.stringify(JSON.parse(this.env.EMERGENCY_DENY ?? '[]'));
    if (!sameRules || typeof brokerOf(this.env).redirect !== 'function') return false;
    return formats === 'max' ? redirectVersion(PREFIX_SCHEMA) : true;
  }

  redirect(contract, release, path, token) {
    return brokerEntrypoint(() => brokerOf(this.env)).redirect(contract, release, path, token);
  }

  headAsset(key) {
    return brokerOf(this.env).headAsset(key);
  }

  openAsset(key, range) {
    return brokerOf(this.env).openAsset(key, range);
  }
}
