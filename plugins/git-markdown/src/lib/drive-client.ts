// The Google client of a git-markdown source with `driveImages`. The Google code (token provider with the
// read-only scope check, approved fetch, runtime secrets, Drive client) is the google-docs connector's, loaded
// only when the setting is used, so a plain git-markdown source has no Google dependency at run time.
// Credentials come only from ctx.credentials; every part of a service-account JSON key is registered as a
// runtime secret before any request, so the engine redacts it everywhere.
import type { SessionContext } from 'foliwake/plugin-api';

import type { DriveImagesSettings } from './drive-images-settings.js';

/** The Google Drive client of `driveImages` (driveClientFor). */
export type GoogleDrive = Awaited<ReturnType<typeof driveClientFor>>;

/** The Google client of `driveImages`, with the credential parts registered as runtime secrets. */
export async function driveClientFor(config: DriveImagesSettings, ctx: SessionContext) {
  const [auth, { createDriveClient }, secretsModule] = await Promise.all([
    import('@foliwake/google-docs/auth'),
    import('@foliwake/google-docs/drive'),
    import('@foliwake/google-docs/secrets'),
  ]);
  const secrets = secretsModule.createSecretRegistry(ctx);
  // The engine knows each credential value as a whole; the parts of a JSON key (private key, its ID,
  // PEM body lines, escaped forms) are registered here, before any request or log line. Without
  // registerSecret every Drive request fails with SOURCE_UNSUPPORTED before a token is used.
  if (typeof ctx.registerSecret === 'function') {
    for (const value of secretsModule.constituentSecrets(ctx.credentials)) {
      secrets.add(value);
    }
  }
  const tokens = auth.createTokenProvider(config.auth, ctx.credentials, secrets, [auth.SCOPE_DRIVE_READONLY]);
  return createDriveClient(tokens);
}
