// `releases.json`, the list that servers read (docs/contracts/engine-releases.md).

/** Readers stop at this size. */
export const MAX_BYTES = 64 * 1024;
const LISTED = 30;

const NOTES = 'https://github.com/foliwake/foliwake/releases/tag/v';

const entryOf = ({ number, date, position, commit, security, breaking }) => ({
  number,
  date,
  position,
  commit,
  security,
  breaking,
  notes: `${NOTES}${number}`,
});

/** The file's text. `releases`: every release there is, the newest first, each with its commit and position. */
export function feedText(releases, listed = LISTED) {
  const all = releases.map(entryOf);
  const feed = {
    version: 1,
    releases: all.slice(0, listed),
    latestSecurity: all.find(({ security }) => security) ?? null,
    complete: all.length <= listed,
  };
  const text = `${JSON.stringify(feed, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(`releases.json would be larger than ${MAX_BYTES} bytes.`);
  return text;
}
