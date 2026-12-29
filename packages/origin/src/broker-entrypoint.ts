// The read broker as the broker Worker serves it over RPC (packages/worker-origin/src/broker.js), and the one
// contract between the broker and delivery Workers. The two are built from the same commit and deployed
// together; there is no compatibility path. A delivery Worker of another contract gets a clear refusal (a
// read of the wrong contract) or no method at all (the old `read`), so a mismatch fails closed: the read is an
// outage, answered 503 once, never an answer misread.
import { answerStream } from './broker-frames.js';
import type { ReadBroker, ReadGrant } from './read-broker.js';

/** The broker contract: the RPC answer's shape (framed, gated). Changed whenever that shape changes. */
export const BROKER_CONTRACT = 'framed-gated/1';

function checkContract(contract: unknown): void {
  if (contract === BROKER_CONTRACT) return;
  const why = `delivery speaks broker contract ${String(contract)}, this broker ${BROKER_CONTRACT}`;
  throw new Error(`${why}: deploy both Workers from the same commit`);
}

/** The broker Worker's RPC methods over the broker `brokerOf` gives. */
export function brokerEntrypoint(brokerOf: () => ReadBroker) {
  return {
    /** One read's framed answer (broker-frames.ts), its body behind delivery's `gate` (broker-gate.ts). */
    readAnswer(contract: string, key: string, grant: ReadGrant | null, gate: ReadableStream<Uint8Array>) {
      checkContract(contract);
      return answerStream((signal) => brokerOf().readStream(key, grant, { signal }), gate);
    },
    redirect(contract: string, release: string, path: string, token: string | null) {
      checkContract(contract);
      return brokerOf().redirect(release, path, token);
    },
    headAsset: (key: string) => brokerOf().headAsset(key),
    openAsset: (key: string, range?: string) => brokerOf().openAsset(key, range),
  };
}
