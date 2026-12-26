// The id of one change of the catalog (docs/contracts/media-catalog.md §3): made once, and sent again unchanged when an
// answer was lost, so that the change is applied at most once.
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const LENGTH = 12;

const stamp = (now: Date): string => now.toISOString().replace(/[-:]|\.\d+/g, '');

/** `rq_<YYYYMMDDThhmmssZ>_<12 random characters>`. */
export function newRequestId(now = new Date()): string {
  const random = crypto.getRandomValues(new Uint8Array(LENGTH));
  return `rq_${stamp(now)}_${Array.from(random, (byte) => ALPHABET[byte % ALPHABET.length]).join('')}`;
}
