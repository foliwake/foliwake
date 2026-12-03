// Secret values of one plugin session and their redaction (see the
// content-source plugins contract).
//
// A session's secret set starts with the source's configured credential
// values. The engine may add its own per-session secrets (none in this
// build: the former Git egress transport, which added its proxy password and
// authorization header, was removed before the merge), and the
// plugin adds values it obtains at run time through
// `SessionContext.registerSecret` (at most 64 distinct values per session; a
// value registered again is free; values shorter than 8 characters are
// refused). Nothing here is persisted; the set is dropped with the session.
//
// What redaction covers is listed in the contract: text the engine
// takes from the plugin or produces itself for diagnostics, attempt rows,
// SyncResult, logs and exception messages. It is not a guarantee about
// arbitrary trusted-plugin behaviour or process memory.

import { userinfoMasker } from '../shared/url-schemes.js';
import type { Origin, SourceDiagnostic } from './plugin-api.js';

/** Distinct values a plugin may register per session. */
export const MAX_REGISTERED_SECRETS = 64;
/** Shorter values cannot be redacted safely (they occur in ordinary text). */
export const MIN_REGISTERED_SECRET_LENGTH = 8;
// Configured credential values shorter than this are not redacted (unchanged rule).
const MIN_REDACTED_LENGTH = 3;

// URL user-info (`scheme://user:secret@`): its characters, then the mask.
const redactUserinfo = userinfoMasker(String.raw`[^/\s@]`, '[redacted]@');

const URL_WITH_PATH = /\b(https?:\/\/)([^/\s?#'"<>`]+)([/?#][^\s'"<>`]*)?/gi;

/**
 * Scheme, host and port only: the path and query of an http(s) URL never
 * reach diagnostics or logs. User-info is
 * replaced as well.
 */
export function stripUrlPaths(text: string): string {
  return text.replace(URL_WITH_PATH, (_match, scheme: string, authority: string) => {
    const at = authority.lastIndexOf('@');
    return `${scheme}${at >= 0 ? `[redacted]@${authority.slice(at + 1)}` : authority}`;
  });
}

export class SecretSet {
  #values: string[] = [];
  #sorted: string[] = [];
  #registered = new Set<string>();
  #closed = false;

  constructor(initial: readonly string[] = []) {
    for (const value of initial) this.#add(value);
  }

  #add(value: string): void {
    if (value.length < MIN_REDACTED_LENGTH || this.#values.includes(value)) return;
    this.#values.push(value);
    this.#sorted = [...this.#values].sort((a, b) => b.length - a.length);
  }

  /** Engine-owned secrets of the session: not counted against the plugin's 64. */
  addEngineSecret(...values: string[]): void {
    for (const value of values) this.#add(value);
  }

  /**
   * `SessionContext.registerSecret`: synchronous; never echoes the value in
   * an exception text.
   */
  register(value: unknown): void {
    if (typeof value !== 'string') throw new TypeError('registerSecret: the value must be a string');
    if (this.#closed) return;
    if (value.length < MIN_REGISTERED_SECRET_LENGTH) throw new TypeError(`registerSecret: a secret must have at least ${MIN_REGISTERED_SECRET_LENGTH} characters to be redacted safely`);
    if (this.#registered.has(value)) return;
    if (this.#registered.size >= MAX_REGISTERED_SECRETS) throw new RangeError(`registerSecret: at most ${MAX_REGISTERED_SECRETS} distinct secrets per session`);
    this.#registered.add(value);
    this.#add(value);
  }

  /** Registered values are forgotten for further registration; already-known values stay redacted until the set is dropped. */
  close(): void {
    this.#closed = true;
  }

  get values(): readonly string[] {
    return this.#values;
  }

  /** True when `text` contains any secret of the set. */
  leaks(text: string | null | undefined): boolean {
    return typeof text === 'string' && this.#values.some((s) => text.includes(s));
  }

  /** Replaces secret values and URL user-info (identifiers keep their paths). */
  redact = (text: string): string => {
    let out = String(text);
    for (const value of this.#sorted) out = out.split(value).join('[redacted]');
    return redactUserinfo(out);
  };

  /** For messages, fixes and log lines: redaction plus URL path/query removal. */
  redactText = (text: string): string => stripUrlPaths(this.redact(text));
}

/** Replaces credential values and URL user-info in text meant for output. */
export function createRedactor(secrets: readonly string[]): (text: string) => string {
  const values = [...new Set(secrets.filter((s) => s.length >= 3))].sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let out = String(text);
    for (const value of values) out = out.split(value).join('[redacted]');
    return redactUserinfo(out);
  };
}

export function redactOrigin(origin: Origin | null, redact: (t: string) => string): Origin | null {
  if (!origin) return null;
  return origin.kind === 'file'
    ? { ...origin, file: redact(origin.file) }
    : { ...origin, document: redact(origin.document), tab: origin.tab === null ? null : redact(origin.tab), element: redact(origin.element), field: origin.field === null ? null : redact(origin.field) };
}

// Plugin diagnostics: secrets redacted; message and fix also lose URL paths/queries (R4 §6.4).
export function redactDiagnostic(d: SourceDiagnostic, redact: (t: string) => string): SourceDiagnostic {
  return { ...d, code: redact(d.code), message: stripUrlPaths(redact(d.message)), fix: d.fix === null ? null : stripUrlPaths(redact(d.fix)), nativeId: d.nativeId === null ? null : redact(d.nativeId), origin: redactOrigin(d.origin, redact) };
}
