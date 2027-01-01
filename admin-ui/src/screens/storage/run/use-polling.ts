// Reads something again and again while the screen that uses it is mounted and the page is visible. A
// hidden page reads nothing; when it is shown again it reads at once, then goes on. After a read that
// failed (the server is down or restarting) the pause doubles each time, up to a minute (pollDelay), so a
// page left open never floods a server that is gone with requests; a good read goes back to `delay`.
import { useEffect } from 'react';

import { pollDelay } from './latest-read';

/** `read` answers whether it reached the server (false: it failed and the pause grows). */
export function usePolling(read: () => Promise<boolean>, delay: number) {
  useEffect(() => {
    let stopped = false;
    let busy = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(() => void tick(), pollDelay(delay, failures));
    };
    const tick = async () => {
      busy = true;
      const reached = await read();
      busy = false;
      failures = reached ? 0 : failures + 1;
      schedule();
    };
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else if (!busy) void tick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [read, delay]);
}
