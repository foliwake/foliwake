// The texts of the engine as the integration shows them. Its commands answer the editors of another system, and keep
// their messages: none may name a folder, the storage or a secret of this server. What the worker writes itself is
// safe; what comes from the engine passes here, thrown (shownError) or as an answer (withShownTexts).
import { toCoreFailure } from '../core/errors.js';
import type { SitePrivateValues } from '../core/runtime.js';
import type { ContentOperationOutcome } from '../operations/content-operation.js';
import { PublishError } from '../publish/errors.js';
import { StateLockedError } from '../shared/state-lock.js';
import { systemErrorText, withoutSystemErrors } from '../shared/system-errors.js';
import { withoutServerPaths } from '../shared/without-paths.js';
import { SourceError, messageForOthers } from '../sources/source-error.js';
import type { SiteEngine } from './engine.js';

const HIDDEN = '<hidden>';
const SEE_LOG = 'The log of the integration server says why.';

/** Results of the publisher whose message is the text of a raw error: what is said instead. */
const RAW_RESULTS: Readonly<Record<string, string>> = {
  PUBLISH_INTERNAL: `The operation failed unexpectedly before the commit; nothing was changed. ${SEE_LOG}`,
  PUBLISH_STORE_FAILED: `The storage of the site failed before the commit; nothing was changed. ${SEE_LOG}`,
};

type Log = (line: string) => void;

/** A text written for people, without the site's private values and folders. Paths of pages stay. */
export function shownText(text: string, { codeRoot, stateDir, roots = [], words }: SitePrivateValues): string {
  const hidden = words.filter((word): word is string => Boolean(word)).sort((a, b) => b.length - a.length);
  // First: a private word inside the text of a file system error would hide the error from its rule.
  const open = hidden.reduce((out, word) => out.split(word).join(HIDDEN), withoutSystemErrors(text));
  const folders = [stateDir, codeRoot, ...roots].filter((dir): dir is string => Boolean(dir));
  return withoutServerPaths(open, folders);
}

/** The message of a thrown error: the engine's coded ones in their own words, any other in a fixed text. */
export function shownError(error: unknown, values: SitePrivateValues): string {
  const coded = error instanceof SourceError || error instanceof PublishError || error instanceof StateLockedError;
  if (coded) return shownText(messageForOthers(error), values);
  if (error instanceof Error && systemErrorText(error) !== null) return messageForOthers(error);
  return toCoreFailure(error).coreError.message;
}

/** The engine with every text of its answers made safe to show; what a raw one said goes to the log. */
export function withShownTexts(engine: SiteEngine, log: Log): SiteEngine {
  const shown = (text: string): string => {
    if (withoutSystemErrors(text) !== text) log(`[integration] shown without its files: ${text}`);
    return shownText(text, engine.privateValues);
  };

  function resultText(operationId: string, code: string | null | undefined, message: string): string {
    const instead = RAW_RESULTS[code ?? ''];
    if (instead === undefined) return shown(message);
    log(`[integration] operation ${operationId} failed: ${code}: ${message}`);
    return instead;
  }

  function shownOutcome(outcome: ContentOperationOutcome): ContentOperationOutcome {
    const { result } = outcome;
    if (result.message === undefined) return outcome;
    const message = resultText(result.operationId, result.code, result.message);
    return { ...outcome, result: { ...result, message } };
  }

  return {
    ...engine,
    async sync(sourceId, request) {
      const outcome = await engine.sync(sourceId, request);
      return { ...outcome, message: shown(outcome.message) };
    },
    preview: async (request) => shownOutcome(await engine.preview(request)),
    publish: async (request) => shownOutcome(await engine.publish(request)),
    async operation(operationId) {
      const operation = await engine.operation(operationId);
      if (operation === null || operation.message === null) return operation;
      return { ...operation, message: resultText(operationId, operation.code, operation.message) };
    },
    async settle(operationId, timeoutMs) {
      const settled = await engine.settle(operationId, timeoutMs);
      return { ...settled, reason: settled.reason === null ? null : shown(settled.reason) };
    },
  };
}
