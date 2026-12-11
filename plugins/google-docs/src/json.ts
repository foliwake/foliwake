// JSON helpers of the Google connectors: a plain-object check and bounded reads of response bodies
// (a body that cannot be parsed is null, never an exception).

/** Error bodies larger than this are not parsed (their reasons are unknown). */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

export function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Body as JSON, or null; bounded by the approved fetch's response limit. */
export async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown;
  } catch {
    return null;
  }
}

/**
 * An error body as JSON, or null: bounded (at most MAX_ERROR_BODY_BYTES are
 * parsed; a larger or unreadable body has no known reasons).
 */
export async function readErrorJson(response: Response): Promise<unknown> {
  try {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_ERROR_BODY_BYTES) return null;
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}
