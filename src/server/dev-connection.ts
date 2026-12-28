// How the pages of `foliwake dev --watch` follow the event stream of the server (dev-reload.ts). A browser opens at
// most six HTTP/1.1 connections to one origin, for all its tabs together. A stream for each tab used them up, and the
// next tab loaded nothing. So the tabs share one stream: a shared worker holds it and tells every tab what it says. The
// worker lives while any tab does, whichever was the first. Without shared workers a page follows a stream of its own.
//
// Both use the same code, FOLLOW, plain ES2017 as the page client is.

import { createHash } from 'node:crypto';

export const DEV_EVENTS_PATH = '/_dev/events';
export const DEV_WORKER_PATH = '/_dev/reload-worker.js';

/**
 * `follow(tell)` keeps a stream open and tells `hello` and `reload` with their data, and `lost` when it ended. It tries
 * again with growing pauses and gives up after about ten minutes. It returns `wake`, which tries at once when no stream
 * is open: somebody just loaded a page, so the server is there.
 */
export const FOLLOW = `function follow(tell) {
    var source = null;
    var timer = null;
    var attempts = 0;
    function lost() {
      if (source) source.close();
      source = null;
      tell('lost');
      attempts++;
      if (attempts > 60) return;
      timer = setTimeout(open, Math.min(1000 * Math.pow(2, attempts - 1), 10000));
    }
    function open() {
      source = new EventSource('${DEV_EVENTS_PATH}');
      source.addEventListener('hello', function (e) {
        attempts = 0;
        tell('hello', JSON.parse(e.data));
      });
      source.addEventListener('reload', function (e) { tell('reload', JSON.parse(e.data)); });
      source.addEventListener('bye', lost);
      // Our own bounded pauses instead of EventSource's endless 1 s retries.
      source.onerror = lost;
    }
    open();
    return function wake() {
      if (source) return;
      clearTimeout(timer);
      attempts = 0;
      open();
    };
  }`;

/** The shared worker: one stream for all tabs of the origin. A tab that joins later is told the state at once. */
export const DEV_WORKER_SCRIPT = `// foliwake dev --watch: one event stream for all open pages.
(function () {
  'use strict';
  var tabs = new Set();
  var state = null; // what a new stream would say now; null: there is none
  ${FOLLOW}
  function tell(type, data) {
    if (type === 'hello') state = data;
    else if (type === 'lost') state = null;
    else state = Object.assign({}, state, { generation: data.generation, problems: data.problems });
    tabs.forEach(function (tab) { tab.postMessage({ type: type, data: data }); });
  }
  var wake = follow(tell);
  self.onconnect = function (event) {
    var tab = event.ports[0];
    tab.onmessage = function (message) {
      if (message.data === 'leave') { tabs.delete(tab); return; }
      tabs.add(tab);
      if (state) tab.postMessage({ type: 'hello', data: state });
      else wake();
    };
  };
})();
`;

// A shared worker is known by its address, and an older one lives while any tab of it is open. The address changes with
// the script, so a page never talks to the worker of another version.
const WORKER_VERSION = createHash('sha256').update(DEV_WORKER_SCRIPT).digest('hex').slice(0, 16);
const DEV_WORKER_URL = `${DEV_WORKER_PATH}?v=${WORKER_VERSION}`;

/** `followShared(tell)` in a page: through the shared worker, else with a stream of its own. */
export const FOLLOW_SHARED = `${FOLLOW}
  function followShared(tell) {
    var worker;
    try {
      worker = new SharedWorker('${DEV_WORKER_URL}');
    } catch (e) { follow(tell); return; } // no shared workers here
    worker.onerror = function () { worker.onerror = null; follow(tell); }; // it could not be loaded
    worker.port.onmessage = function (e) { tell(e.data.type, e.data.data); };
    worker.port.postMessage('join');
    window.addEventListener('pagehide', function () { worker.port.postMessage('leave'); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) worker.port.postMessage('join'); });
  }`;
