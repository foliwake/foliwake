// Code that goes live is checked against the store file by file (verifyCodeArtifact with
// `reuse: false`) by the operation that makes it live, and again right before every CAS of that
// operation unless this process already checked it for the same operation: so the first commit pays
// one check, while a recovery that resends a persisted CAS (another process, or after a restart)
// checks the code anew. The operations that change live code or restore a historical pair: code
// release, code rebase, code rollback, site migration and full rollback.
//
// A remembered check holds only while the store has shown no integrity failure since
// (storeIntegrityGeneration: a damaged object found by any operation of this process, or a failed
// verification); a failed check forgets every check of its operation.
import { requiredSettingsReader } from '@foliwake/release-formats/site-settings';
import { type CodeArtifact, storeIntegrityGeneration, verifyCodeArtifact } from './code-artifact.js';
import type { OperationKind } from './db.js';
import type { CodeReleaseId } from './records.js';
import type { Store } from '../store/types.js';

const LIVE_CODE_KINDS: ReadonlySet<OperationKind> = new Set<OperationKind>([
  'code_release',
  'rollback_code',
  'site_migration',
  'rollback_full',
]);

/** Operations remembered as having checked their code in this process (oldest leave first). */
const MAX_OPERATIONS = 64;

export interface LiveCodeCheck {
  /** Checks `cdId` file by file now, for `operation`, and remembers that it did. */
  verify(operation: string, cdId: CodeReleaseId): Promise<CodeArtifact>;
  /** Before a live CAS of `intent`: checks the code it makes live unless `intent`'s operation did in this process. */
  beforeCas(
    intent: { operation_id: string; kind: OperationKind; channel: string | null },
    cdId: CodeReleaseId,
  ): Promise<number | undefined>;
}

type Checked = { generation: number; level: number };

type OnVerified = (artifact: CodeArtifact) => void;

export function createLiveCodeCheck(store: Store, onVerified: OnVerified = () => {}): LiveCodeCheck {
  // operation → code release → the store's integrity generation when that check passed
  const checked = new Map<string, Map<CodeReleaseId, Checked>>();
  const remember = (operation: string, artifact: CodeArtifact, generation: number): void => {
    const codes = checked.get(operation) ?? new Map<CodeReleaseId, Checked>();
    codes.set(artifact.id, { generation, level: requiredSettingsReader(artifact.record) });
    checked.delete(operation);
    checked.set(operation, codes);
    while (checked.size > MAX_OPERATIONS) {
      checked.delete(checked.keys().next().value as string);
    }
  };
  const verify = async (operation: string, cdId: CodeReleaseId): Promise<CodeArtifact> => {
    const generation = storeIntegrityGeneration(store);
    let artifact: CodeArtifact;
    try {
      artifact = await verifyCodeArtifact(store, cdId, { reuse: false });
    } catch (error) {
      checked.delete(operation);
      throw error;
    }
    if (generation === storeIntegrityGeneration(store)) remember(operation, artifact, generation);
    onVerified(artifact);
    return artifact;
  };
  return {
    verify,
    async beforeCas(intent, cdId) {
      if (intent.channel === 'preview' || !LIVE_CODE_KINDS.has(intent.kind)) return;
      const known = checked.get(intent.operation_id)?.get(cdId);
      if (known?.generation === storeIntegrityGeneration(store)) return known.level;
      const artifact = await verify(intent.operation_id, cdId);
      return requiredSettingsReader(artifact.record);
    },
  };
}
