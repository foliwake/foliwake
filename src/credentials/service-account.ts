// What may be said about a Google service-account JSON key without showing it: its e-mail
// address (the folder is shared with it) and its project. The same shape check as the Drive
// connectors (plugins/google-docs/src/grants.ts): `type` service_account, `client_email`, a readable
// `private_key`. `private_key_id` is never read: it is not needed and says more than necessary.
// Problems are fixed texts: a parse error of a key would quote the key.
import { createPrivateKey } from 'node:crypto';

export interface ServiceAccountFacts {
  clientEmail: string;
  projectId: string | null;
}

export type ServiceAccountCheck = { ok: true; facts: ServiceAccountFacts } | { ok: false; problem: string };

const EMAIL = /^[^\s@]{1,200}@[A-Za-z0-9.-]{1,200}$/;
const PROJECT = /^[a-z][a-z0-9-]{4,62}$/;
const NOT_A_KEY = 'This is not a Google service-account JSON key (type, client_email and private_key are required).';

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Whether the text claims to be a service-account key (then it must pass `checkServiceAccountKey`). */
export function looksLikeServiceAccountKey(text: string): boolean {
  return parseObject(text)?.type === 'service_account';
}

function readablePrivateKey(pem: string): boolean {
  try {
    createPrivateKey(pem);
    return true;
  } catch {
    return false;
  }
}

export function checkServiceAccountKey(text: string): ServiceAccountCheck {
  const key = parseObject(text);
  if (key === null || key.type !== 'service_account') return { ok: false, problem: NOT_A_KEY };
  const { client_email: clientEmail, private_key: privateKey, project_id: projectId } = key;
  if (typeof clientEmail !== 'string' || !EMAIL.test(clientEmail)) return { ok: false, problem: NOT_A_KEY };
  if (typeof privateKey !== 'string') return { ok: false, problem: NOT_A_KEY };
  if (!readablePrivateKey(privateKey))
    return { ok: false, problem: 'The private key of this service-account key cannot be read.' };
  const project = typeof projectId === 'string' && PROJECT.test(projectId) ? projectId : null;
  return { ok: true, facts: { clientEmail, projectId: project } };
}

/** The facts of a value that is a valid service-account key, else null. */
export function serviceAccountFacts(text: string): ServiceAccountFacts | null {
  const checked = checkServiceAccountKey(text);
  return checked.ok ? checked.facts : null;
}
