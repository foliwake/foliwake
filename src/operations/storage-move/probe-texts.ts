// The fixed texts of a storage check, by step and outcome. They name no bucket, endpoint, folder or key:
// the answer of a check goes to the owner's browser, and the provider's own text is never passed on.

export const STEP_TEXTS = {
  envSet: 'The key variables are set on this server (their values are never shown).',
  envLocal: 'Storage on this server needs no keys.',
  envKeyIdMissing:
    'The variable named for the key ID is not set on this server. Set it, restart Foliwake, then check again.',
  envSecretMissing:
    'The variable named for the secret is not set on this server. Set it, restart Foliwake, then check again.',
  reachOk: 'The bucket answers.',
  reachLocal: 'The storage folder is on this server.',
  reachLocalLater: 'The storage folder is made on this server when the move starts.',
  reachMissing: 'The bucket does not exist. Create it first: Foliwake never creates a bucket here.',
  reachDenied: 'The key was refused when it opened the bucket.',
  reachFailed: 'The storage did not answer.',
  reachNoFolder: 'The folder for storage on this server does not exist or cannot be written.',
  listOk: 'The key may list the bucket.',
  listFailed: 'The key may not list the bucket.',
  emptyOk: 'The bucket is empty.',
  emptyOwn: 'The bucket holds an earlier copy of this site; a move goes on from it.',
  emptyNot: 'The bucket already holds files. Choose an empty bucket.',
  emptyOwnUnrecorded:
    'The bucket holds an earlier copy of this site that no move here started. Choose an empty bucket, or empty it.',
  emptyUsed:
    'A media catalog was kept in the bucket before, and it cannot be used again, also not to move back. ' +
    'Choose a new, empty bucket.',
  emptyForeign: 'The bucket holds another Foliwake site.',
  writeOk: 'The key may write a test file.',
  writeFailed: 'The key may not write to the bucket.',
  readOk: 'The test file reads back unchanged.',
  readFailed: 'The test file could not be read back unchanged.',
  conditionalOk: 'The storage supports the safe writes publishing needs.',
  conditionalFailed: 'The storage does not support the safe writes publishing needs.',
  deleteOk: 'The key may delete files; the test files are gone.',
  deleteFailed: 'The key may not delete files. A move needs it to clean up after a cancel.',
  spaceOk: 'There is enough free disk space.',
  spaceLow: 'There is not enough free disk space: a move needs about 1.2 times the size of the site.',
  spaceUnknown: "The size of the site is not known yet: check the site's storage first.",
  notNeeded: 'Checked when the move makes the folder.',
} as const;
