// The error of a failed management API request: status, code, field errors and what the server sees now.
import type { ApiErrorBody, NamedVersion } from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string>;
  readonly currentRevision: string | undefined;
  /** 409 PREVIEW_CHANGED (compare): the preview release the server sees now. */
  readonly currentRelease: string | null | undefined;
  /** 409 NAME_CONFLICT: the version's name the server sees now (null: no name now; undefined: not sent). */
  readonly currentName: NamedVersion | null | undefined;

  constructor(status: number, body: ApiErrorBody['error'] | undefined) {
    super(body?.message ?? `Request failed (${status}).`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.code ?? (status === 0 ? 'NETWORK' : `HTTP_${status}`);
    this.fields = body?.fields ?? {};
    this.currentRevision = body?.currentRevision;
    this.currentRelease = (body as { currentRelease?: string | null } | undefined)?.currentRelease;
    this.currentName =
      this.code === 'NAME_CONFLICT' ? (body as { current?: NamedVersion | null } | undefined)?.current : undefined;
  }
}
