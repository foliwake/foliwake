// Opens a URL in the browser of this computer (open on macOS, xdg-open elsewhere; nothing on
// Windows). Without a browser nothing happens: the callers print the address too.
import { spawn } from 'node:child_process';

export function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? null : 'xdg-open';
  if (!command) return;
  const child = spawn(command, [url], { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // no browser: the address is printed
  child.unref();
}
