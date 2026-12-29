// Integration connections.
//
// One JSON file names the connections a `foliwake integration serve`
// process accepts. A connection binds ONE external editor system (a Drupal
// site) to ONE configured Foliwake site and ONE of its snapshot-mode sources.
// The file holds environment variable NAMES only, never a secret: the
// service token, the freshness token and the review Basic login are read
// from the environment when the server starts.
//
//   {
//     "version": 1,
//     "server": { "host": "127.0.0.1", "port": 8095, "reviewBaseUrl": "http://127.0.0.1:8095" },
//     "connections": [{
//       "id": "shop", "site": "shop", "sourceId": "drupal", "languages": ["en"],
//       "serviceTokenEnv": "FOLIWAKE_SHOP_SERVICE_TOKEN",
//       "freshness": { "baseUrl": "http://127.0.0.1:8890", "tokenEnv": "FOLIWAKE_SHOP_FRESHNESS_TOKEN",
//                      "allowPrivateHosts": ["127.0.0.1"], "timeoutMs": 10000 },
//       "review": { "basicUserEnv": "FOLIWAKE_SHOP_REVIEW_USER", "basicPasswordEnv": "FOLIWAKE_SHOP_REVIEW_PASSWORD" },
//       "drupalOrigin": "http://127.0.0.1:8890",
//       "receiptTtlSeconds": 1800, "assertionMaxAgeSeconds": 60, "precommitTimeoutMs": 30000, "active": true
//     }]
//   }
//
// receiptTtlSeconds (review record expiry) is PROVISIONAL (D14);
// assertionMaxAgeSeconds is PROVISIONAL (D13). Both are configurable.
import { readFile } from 'node:fs/promises';

import type { Env } from '@foliwake/release-formats/brand';
import { credentialEnvProblem } from '../sites/credential-env.js';

/** The connections file of `foliwake server`, in its data folder beside the configuration. */
export const CONNECTIONS_FILE = 'foliwake.connections.json';

export const INTEGRATION_PROTOCOL = 'foliwake-integration/1';
export const DEFAULT_INTEGRATION_PORT = 8095;
/** PROVISIONAL (D14): review record (receipt) lifetime. */
export const DEFAULT_RECEIPT_TTL_SECONDS = 1800;
/** PROVISIONAL (D13): maximum age of an actor assertion. */
export const DEFAULT_ASSERTION_MAX_AGE_SECONDS = 60;
export const DEFAULT_FRESHNESS_TIMEOUT_MS = 10_000;
export const DEFAULT_PRECOMMIT_TIMEOUT_MS = 30_000;
export const MIN_SERVICE_TOKEN_LENGTH = 32;
export const DEFAULT_FRESHNESS_BUDGET_MS = 60_000;
export const DEFAULT_COMMAND_DEADLINE_SECONDS = 1800;
export const MAX_COMMAND_DEADLINE_SECONDS = 24 * 3600;

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const LANGCODE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

export interface FreshnessConfig {
  /** Drupal origin serving `GET /foliwake/v1/freshness/{uuid}/{langcode}` (http or https, no userinfo, no query). */
  baseUrl: string;
  tokenEnv: string;
  /** Hosts allowed although they resolve to non-public addresses (explicit operator configuration, as `operator.allowPrivateHosts`). */
  allowPrivateHosts: string[];
  timeoutMs: number;
}

export interface ConnectionConfig {
  id: string;
  site: string;
  sourceId: string;
  languages: string[];
  serviceTokenEnv: string;
  freshness: FreshnessConfig;
  review: { basicUserEnv: string; basicPasswordEnv: string };
  /** Browser-facing Drupal origin for the review toolbar links (default: freshness.baseUrl). */
  drupalOrigin: string;
  receiptTtlSeconds: number;
  /** Total time one command may spend in freshness requests (each request is also bounded by freshness.timeoutMs). */
  freshnessBudgetMs: number;
  /** Overall bound of one command from its submission: afterwards it is failed (or, with a publisher operation, only reconciled). */
  commandDeadlineSeconds: number;
  assertionMaxAgeSeconds: number;
  precommitTimeoutMs: number;
  /** false: the connection is configured but suspended (every command is refused at accept, claim and precommit). */
  active: boolean;
}

export interface IntegrationConfig {
  file: string;
  server: { host: string; port: number; reviewBaseUrl: string | null };
  connections: ConnectionConfig[];
}

/** The secrets of a connection, read from the environment (never logged or returned). */
export interface ConnectionSecrets {
  serviceToken: string;
  freshnessToken: string;
  reviewUser: string;
  reviewPassword: string;
}

export class IntegrationConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationConfigError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function fail(file: string, field: string, message: string): never {
  throw new IntegrationConfigError(`${file}: ${field}: ${message}`);
}

function envName(file: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || !ENV_NAME.test(value)) fail(file, field, 'must be the NAME of an environment variable (upper case, digits, underscore), never the secret itself');
  const problem = credentialEnvProblem(value, 'this variable');
  if (problem) fail(file, field, problem);
  return value;
}

function positive(file: string, field: string, value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > max) fail(file, field, `must be a positive whole number up to ${max}`);
  return value;
}

function httpUrl(file: string, field: string, value: unknown): string {
  if (typeof value !== 'string') fail(file, field, 'must be an http(s) URL');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(file, field, 'must be an http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(file, field, 'must use http or https');
  if (url.username || url.password) fail(file, field, 'must not contain user information');
  if (url.search || url.hash) fail(file, field, 'must not contain a query or fragment');
  return url.href.replace(/\/+$/, '');
}

/** Validates the parsed connections file (no environment access). */
export function parseIntegrationConfig(raw: unknown, file: string): IntegrationConfig {
  if (!isRecord(raw)) fail(file, '(root)', 'must be a JSON object');
  if (raw.version !== 1) fail(file, 'version', 'must be 1');
  const server = raw.server === undefined ? {} : raw.server;
  if (!isRecord(server)) fail(file, 'server', 'must be an object');
  const host = server.host === undefined ? '127.0.0.1' : server.host;
  if (typeof host !== 'string' || host === '') fail(file, 'server.host', 'must be a host name or address');
  const port = server.port === undefined ? DEFAULT_INTEGRATION_PORT : server.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) fail(file, 'server.port', 'must be a port number');
  const reviewBaseUrl = server.reviewBaseUrl === undefined || server.reviewBaseUrl === null ? null : httpUrl(file, 'server.reviewBaseUrl', server.reviewBaseUrl);
  if (!Array.isArray(raw.connections) || raw.connections.length === 0) fail(file, 'connections', 'must list at least one connection');
  const ids = new Set<string>();
  const connections = raw.connections.map((entry, i): ConnectionConfig => {
    const at = `connections[${i}]`;
    if (!isRecord(entry)) fail(file, at, 'must be an object');
    const { id, site, sourceId, languages, freshness, review } = entry;
    if (typeof id !== 'string' || !ID.test(id)) fail(file, `${at}.id`, 'must be a lower-case ID (letters, digits, -)');
    if (ids.has(id)) fail(file, `${at}.id`, `connection "${id}" is listed twice`);
    ids.add(id);
    if (typeof site !== 'string' || site === '') fail(file, `${at}.site`, 'must name a site of the project configuration');
    if (typeof sourceId !== 'string' || sourceId === '') fail(file, `${at}.sourceId`, 'must name a source of that site');
    if (!Array.isArray(languages) || languages.length === 0 || !languages.every((l) => typeof l === 'string' && LANGCODE.test(l))) fail(file, `${at}.languages`, 'must list language codes such as "en"');
    if (!isRecord(freshness)) fail(file, `${at}.freshness`, 'must be an object { baseUrl, tokenEnv }');
    const allow = freshness.allowPrivateHosts ?? [];
    if (!Array.isArray(allow) || !allow.every((h) => typeof h === 'string' && h !== '')) fail(file, `${at}.freshness.allowPrivateHosts`, 'must be a list of host names or addresses');
    if (!isRecord(review)) fail(file, `${at}.review`, 'must be an object { basicUserEnv, basicPasswordEnv }');
    if (entry.active !== undefined && typeof entry.active !== 'boolean') fail(file, `${at}.active`, 'must be true or false');
    return {
      id,
      site,
      sourceId,
      languages: [...new Set(languages as string[])],
      serviceTokenEnv: envName(file, `${at}.serviceTokenEnv`, entry.serviceTokenEnv),
      freshness: {
        baseUrl: httpUrl(file, `${at}.freshness.baseUrl`, freshness.baseUrl),
        tokenEnv: envName(file, `${at}.freshness.tokenEnv`, freshness.tokenEnv),
        allowPrivateHosts: (allow as string[]).map((h) => h.toLowerCase().replace(/^\[|\]$/g, '')),
        timeoutMs: positive(file, `${at}.freshness.timeoutMs`, freshness.timeoutMs, DEFAULT_FRESHNESS_TIMEOUT_MS, 120_000),
      },
      review: {
        basicUserEnv: envName(file, `${at}.review.basicUserEnv`, review.basicUserEnv),
        basicPasswordEnv: envName(file, `${at}.review.basicPasswordEnv`, review.basicPasswordEnv),
      },
      drupalOrigin: entry.drupalOrigin === undefined ? httpUrl(file, `${at}.freshness.baseUrl`, freshness.baseUrl) : httpUrl(file, `${at}.drupalOrigin`, entry.drupalOrigin),
      receiptTtlSeconds: positive(file, `${at}.receiptTtlSeconds`, entry.receiptTtlSeconds, DEFAULT_RECEIPT_TTL_SECONDS, 7 * 24 * 3600),
      assertionMaxAgeSeconds: positive(file, `${at}.assertionMaxAgeSeconds`, entry.assertionMaxAgeSeconds, DEFAULT_ASSERTION_MAX_AGE_SECONDS, 3600),
      freshnessBudgetMs: positive(file, `${at}.freshnessBudgetMs`, entry.freshnessBudgetMs, DEFAULT_FRESHNESS_BUDGET_MS, 600_000),
      commandDeadlineSeconds: positive(file, `${at}.commandDeadlineSeconds`, entry.commandDeadlineSeconds, DEFAULT_COMMAND_DEADLINE_SECONDS, MAX_COMMAND_DEADLINE_SECONDS),
      precommitTimeoutMs: positive(file, `${at}.precommitTimeoutMs`, entry.precommitTimeoutMs, DEFAULT_PRECOMMIT_TIMEOUT_MS, 600_000),
      active: entry.active ?? true,
    };
  });
  return { file, server: { host, port, reviewBaseUrl }, connections };
}

export async function loadIntegrationConfig(file: string): Promise<IntegrationConfig> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new IntegrationConfigError(`${file}: cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new IntegrationConfigError(`${file}: is not valid JSON`);
  }
  return parseIntegrationConfig(raw, file);
}

/** Reads a connection's secrets from `env`; the message names missing variables, never values. */
export function connectionSecrets(connection: ConnectionConfig, env: Env = process.env): ConnectionSecrets {
  const read = (name: string, what: string, min = 1): string => {
    const value = env[name];
    if (value === undefined || value === '') throw new IntegrationConfigError(`connection "${connection.id}": environment variable ${name} (${what}) is not set`);
    if (value.length < min) throw new IntegrationConfigError(`connection "${connection.id}": environment variable ${name} (${what}) must be at least ${min} characters long`);
    return value;
  };
  return {
    serviceToken: read(connection.serviceTokenEnv, 'service token', MIN_SERVICE_TOKEN_LENGTH),
    freshnessToken: read(connection.freshness.tokenEnv, 'freshness token'),
    reviewUser: read(connection.review.basicUserEnv, 'review login user'),
    reviewPassword: read(connection.review.basicPasswordEnv, 'review login password'),
  };
}
