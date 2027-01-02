// The requests that `preview` and `publish` make of the publisher, from their command lines. A member that the command
// line does not give is left out.
import type { ExpectedVersion } from '../publish/db.js';
import type { PagesRequest, PreviewRequest } from '../publish/publisher-requests.js';
import type { SourceInputs } from '../operations/source-inputs.js';
import type { CommandOptions } from './commands.js';

type Inputs = SourceInputs | null;

function commonOf({ collection = [] }: CommandOptions, inputs: Inputs) {
  return {
    requestedBy: 'cli',
    ...(inputs ? { inputs } : {}),
    ...(collection.length > 0 ? { collections: collection } : {}),
  };
}

export function previewRequest(
  pages: string[],
  options: CommandOptions,
  inputs: Inputs,
  pinnedBase: string | null | undefined,
): PreviewRequest {
  return {
    ...commonOf(options, inputs),
    ...(pages.length > 0 ? { pages } : {}),
    ...(pinnedBase !== undefined ? { pinnedBase } : {}),
    ...(options.code ? { compilationCode: options.code } : {}),
  };
}

export function publishRequest(
  pages: string[],
  options: CommandOptions,
  inputs: Inputs,
  expect: ExpectedVersion | null | undefined,
): PagesRequest {
  return { ...commonOf(options, inputs), pages, ...(expect ? { expect } : {}) };
}
