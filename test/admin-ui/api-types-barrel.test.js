// admin-ui/src/api/types.ts is a barrel (`export *` of api/types/*.ts). It must export the same names the single
// file exported before the split, so the 55 importers keep compiling unchanged and no name is lost or ambiguous.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import ts from 'typescript';

import { ROOT } from '../core/code-shape.js';

// Taken from the single types.ts before the split (after `Problem`/`SiteProblem` were told apart).
// A type added since is listed too, so every new name is a deliberate one.
const NAMES = [
  'AddressDefaults', 'AddressPreviewRequest', 'AddressPreviewResponse', 'ApiErrorBody', 'BlockedReason',
  'BranchPreview', 'CdnProvider', 'CdnProviderId', 'CdnProvidersView', 'CheckResult', 'CloudflareSiteInspection',
  'CodeRolloutBranches', 'CodeRolloutReady', 'CodeRolloutResult', 'CodeRolloutView', 'CompareBody', 'CompareSide',
  'CredentialFieldSpec', 'CredentialRef', 'DisabledPlugin', 'DraftCheck', 'DraftCheckResponse', 'DraftFinalizeResponse', 'DraftLastOperation',
  'DraftOperation', 'DraftStage', 'DraftSummary', 'DraftView', 'EngineAdvice', 'EngineNotice',
  'EngineRelease', 'EngineStatus', 'EngineUpdatesView', 'ExpectedVersion', 'HistoryAt', 'HistoryAvailability',
  'HistoryEntry', 'HistoryPage', 'HistoryPageEntry', 'HistoryPages', 'IdentitySummary', 'InitializeResult', 'Job',
  'JobStep', 'KnownErrorCode', 'LinkMode', 'Listeners', 'LiveDelivery', 'NameResult', 'NamedVersion',
  'NamedVersionsPage', 'OmittedPage', 'OperatorSettings', 'PageCompare', 'PageComparison', 'PendingChange',
  'PendingView', 'PinnedRevision', 'PlannedPlugin', 'PluginCapabilities', 'PluginDescriptor', 'PluginEntry',
  'PluginHelp', 'PluginOrigin', 'PluginRegistryView', 'PreviewAttempt', 'PreviewChanges', 'Problem', 'ProgressStep',
  'ProjectView', 'PublishDelivery', 'RawSiteConfig', 'RawSiteStorage', 'RawSourceConfig', 'ReleaseLinks',
  'ReleasePage', 'ReleasePointer', 'ReleaseView', 'ResolvedAddresses', 'RestartRequirement', 'SaveResponse',
  'SessionState', 'SharedSettings', 'SiteAddresses', 'SiteDiagnostic', 'SiteIdRules', 'SiteImpact', 'SiteProblem',
  'SiteRefs',
  'SiteStatus', 'SiteSummary', 'SiteView', 'SourceCheckState', 'SourceInput', 'SourceLink', 'SourceLinkReason',
  'SourcePendingView', 'SourceStates', 'SourceSyncState', 'SourceView', 'StorageWriteResult', 'SyncAttempt', 'Trace',
  'UnavailablePlugin', 'ValidateRequest', 'ValidateResponse', 'isInstalled',
];

function exportsOf(file) {
  const program = ts.createProgram([file], {
    noEmit: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
  });
  const checker = program.getTypeChecker();
  const errors = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  const module = checker.getSymbolAtLocation(program.getSourceFile(file));
  return { names: checker.getExportsOfModule(module).map((symbol) => symbol.name), errors };
}

test('the api/types barrel exports the same names as the single file did', () => {
  const { names, errors } = exportsOf(path.join(ROOT, 'admin-ui/src/api/types.ts'));
  assert.deepEqual(errors, [], 'the barrel and its files compile (an ambiguous `export *` name is an error)');
  assert.deepEqual([...names].sort(), [...NAMES].sort());
});
