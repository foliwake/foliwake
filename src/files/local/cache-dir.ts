// The user's cache folder of the CLI's file commands (file-layer §8.3, §8.4): shared by every project of the user on
// this computer, never by another user. It is a cache: deleting it costs reads and downloads, nothing else.
//   macOS    ~/Library/Caches/foliwake
//   Windows  %LOCALAPPDATA%\foliwake\cache
//   other    $XDG_CACHE_HOME/foliwake, else ~/.cache/foliwake
// FOLIWAKE_CACHE_DIR names another folder (tests, a shared runner).
import os from 'node:os';
import path from 'node:path';

/** The cache folder for this user, from the environment and the platform. */
export function userCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) {
  if (env.FOLIWAKE_CACHE_DIR) return path.resolve(env.FOLIWAKE_CACHE_DIR);
  const home = env.HOME ?? os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'foliwake');
  if (platform === 'win32')
    return path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'foliwake', 'cache');
  return path.join(env.XDG_CACHE_HOME ?? path.join(home, '.cache'), 'foliwake');
}
