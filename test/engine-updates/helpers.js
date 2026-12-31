// A list of engine releases for the tests. The numbers are examples: they are of no real release.
export const COMMIT = 'a'.repeat(40);

export const release = (number, position, more = {}) => ({
  number,
  date: '2027-01-12',
  position,
  commit: COMMIT,
  security: false,
  breaking: false,
  notes: `https://github.com/foliwake/foliwake/releases/tag/v${number}`,
  ...more,
});

/** `releases`: the newest first. The newest security release is found in them unless it is given. */
export const feedOf = (releases, more = {}) => ({
  version: 1,
  releases,
  latestSecurity: releases.find(({ security }) => security) ?? null,
  complete: true,
  ...more,
});
