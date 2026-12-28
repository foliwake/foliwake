// `foliwake dev --watch`: debounced reload events over SSE, problems and
// recovery, the injected client, and cleanup on close.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rename } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { helpOf, parseDev } from '../helpers/dev-command-line.js';
import { startDevServer } from '../../dist/server/server.js';
import { injectDevClient } from '../../dist/server/dev-reload.js';
import { createCodeWatcher, resolveWatchPolling } from '../../dist/server/code-watcher.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT, createWorkspace, get, startServer } from './helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');

// Longer than the code polling interval below: where polling is used (the macOS default), saves
// straddling one poll must still merge into one reload.
const DEBOUNCE = 300;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// `promise`, or `onTimeout()` after `ms`. The timer is always cleared: an uncleared guard timer
// keeps the test process alive until it fires (a 120 s one did, after every test had passed).
async function within(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (error) {
        reject(error);
      }
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// An open event stream: parsed events, `next(type)`, `ended`.
function openEvents(origin) {
  const events = [];
  const waiters = [];
  let ended = false;
  let resolveEnded;
  const endedPromise = new Promise((resolve) => (resolveEnded = resolve));
  const req = http.get(`${origin}/_dev/events`, (res) => {
    let buffer = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (!type) continue;
        events.push({ type, data: data ? JSON.parse(data) : null });
        for (const w of [...waiters]) w();
      }
    });
    res.on('end', () => {
      ended = true;
      resolveEnded();
      for (const w of [...waiters]) w();
    });
    res.on('error', () => {});
  });
  req.on('error', () => {});
  const stream = {
    events,
    get ended() {
      return ended;
    },
    endedPromise,
    response: new Promise((resolve) => req.once('response', resolve)),
    of: (type) => events.filter((e) => e.type === type),
    // Resolves with the `count`-th event of `type` (1-based), within `timeoutMs`.
    next(type, count, timeoutMs = 8000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = stream.of(type);
          if (found.length >= count) {
            waiters.splice(waiters.indexOf(check), 1);
            clearTimeout(timer);
            resolve(found[count - 1]);
          }
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(check), 1);
          reject(new Error(`no ${type} #${count}; got ${JSON.stringify(events)}`));
        }, timeoutMs);
        waiters.push(check);
        check();
      });
    },
    close: () => req.destroy(),
  };
  return stream;
}

async function startWatching(workspace, extra = {}) {
  const logs = [];
  const server = await startDevServer({
    cwd: workspace.cwd,
    port: 0,
    log: (text) => logs.push(text),
    rescanIntervalMs: 200,
    liveReload: { debounceMs: DEBOUNCE, codePollingIntervalMs: 100, ...extra },
  });
  const { port } = server.address();
  return { server, logs, origin: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe('dev --watch command line', () => {
  test('--watch is a dev flag; without it the option is off', async () => {
    assert.equal((await parseDev(['--watch'])).watch, true);
    assert.notEqual((await parseDev([])).watch, true);
    assert.equal((await parseDev(['--watch', '--port', '0'])).port, 0);
    assert.match(helpOf('dev'), /--watch/);
    assert.doesNotMatch(helpOf('preview'), /--watch/);
  });

  test('the client is injected once, before </head>', () => {
    const html = injectDevClient('<!doctype html><html><head><title>x</title></head><body></body></html>');
    assert.equal(html.match(/\/_dev\/reload\.js/g).length, 1);
    assert.ok(html.indexOf('/_dev/reload.js') < html.indexOf('</head>'));
  });
});

describe('dev without --watch keeps manual refresh', () => {
  let workspace;
  let app;
  before(async () => {
    workspace = await createWorkspace();
    app = await startServer(workspace);
  });
  after(async () => {
    await app?.close();
    await workspace?.remove();
  });

  test('no events endpoint, no client script, no injected tag', async () => {
    assert.equal((await get(app.origin, '/_dev/events')).status, 404);
    assert.equal((await get(app.origin, '/_dev/reload.js')).status, 404);
    const html = await (await get(app.origin, '/')).text();
    assert.doesNotMatch(html, /_dev\/reload\.js|EventSource/);
  });
});

describe('dev --watch', () => {
  let workspace;
  let app;
  before(async () => {
    workspace = await createWorkspace();
    app = await startWatching(workspace);
  });
  after(async () => {
    await app?.close();
    await workspace?.remove();
  });

  test('pages, diagnostics and 404 pages carry the client; endpoints are GET-only and same-origin', async () => {
    for (const pathname of ['/', '/_dev/diagnostics', '/nope']) {
      const html = await (await get(app.origin, pathname)).text();
      const client = /<script src="\/_dev\/reload\.js" data-generation="\d+" data-server="[\w-]+" defer><\/script>\n<\/head>/;
      assert.match(html, client, pathname);
    }
    const script = await get(app.origin, '/_dev/reload.js');
    assert.equal(script.status, 200);
    assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(await script.text(), /new SharedWorker\('\/_dev\/reload-worker\.js\?v=[0-9a-f]{16}'\)/);
    const worker = await get(app.origin, '/_dev/reload-worker.js');
    assert.equal(worker.status, 200);
    assert.equal(worker.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(await worker.text(), /new EventSource\('\/_dev\/events'\)/);
    const post = await get(app.origin, '/_dev/events', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET');
    assert.equal((await get(app.origin, '/_dev/events', { method: 'HEAD' })).status, 405);
    const misdirected = await new Promise((resolve, reject) => {
      http.get(`${app.origin}/_dev/events`, { headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(misdirected, 421);

    const stream = openEvents(app.origin);
    try {
      const res = await stream.response;
      assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
      assert.equal(res.headers['access-control-allow-origin'], undefined);
      const hello = await stream.next('hello', 1);
      assert.equal(typeof hello.data.serverId, 'string');
      assert.deepEqual(hello.data.problems, []);
    } finally {
      stream.close();
    }
  });

  test('one CSS edit → exactly one reload event', async () => {
    const stream = openEvents(app.origin);
    try {
      await stream.next('hello', 1);
      await workspace.write('styles/styles.css', 'body { color: rebeccapurple; }\n');
      const reload = await stream.next('reload', 1);
      assert.deepEqual(reload.data.files, ['styles/styles.css']);
      assert.deepEqual(reload.data.problems, []);
      await sleep(DEBOUNCE * 4 + 400);
      assert.equal(stream.of('reload').length, 1, JSON.stringify(stream.events));
    } finally {
      stream.close();
    }
  });

  test('change generation: hello, reload events and page tags carry it; a reconnect after missed changes sees a newer one', async () => {
    const page = async () => Number(/data-generation="(\d+)"/.exec(await (await fetch(`${app.origin}/`)).text())[1]);
    const first = openEvents(app.origin);
    let start;
    try {
      start = (await first.next('hello', 1)).data.generation;
      assert.equal(typeof start, 'number');
      assert.equal(await page(), start, 'a page rendered now carries the current generation');
    } finally {
      first.close(); // disconnected: the next change has no listener
    }
    await workspace.write('styles/styles.css', 'body { color: olive; }\n');
    const deadline = Date.now() + 10000;
    while ((await page()) === start) {
      assert.ok(Date.now() < deadline, 'the change was flushed while nobody listened');
      await sleep(50);
    }
    const second = openEvents(app.origin);
    try {
      const hello = await second.next('hello', 1);
      assert.equal(hello.data.generation, start + 1, 'the reconnecting client learns it missed a change');
      await workspace.write('styles/styles.css', 'body { color: navy; }\n');
      const reload = await second.next('reload', 1);
      assert.equal(reload.data.generation, start + 2);
    } finally {
      second.close();
    }
  });

  test('several rapid saves → one reload event naming every file', async () => {
    const stream = openEvents(app.origin);
    try {
      await stream.next('hello', 1);
      await workspace.write('styles/styles.css', 'body { color: teal; }\n');
      await sleep(20);
      await workspace.replace('components/accordion/accordion.js', "const LABEL_EXPAND = 'Expand all';", "const LABEL_EXPAND = 'Expand';");
      await sleep(20);
      await workspace.write('components/hero/hero.css', '.hero { color: navy; }\n');
      const reload = await stream.next('reload', 1);
      assert.deepEqual(reload.data.files, ['components/accordion/accordion.js', 'components/hero/hero.css', 'styles/styles.css']);
      await sleep(DEBOUNCE * 4 + 400);
      assert.equal(stream.of('reload').length, 1, JSON.stringify(stream.events));
    } finally {
      stream.close();
    }
  });

  test('a broken components.json is reported with a fix, and its correction recovers', async () => {
    const original = await workspace.read('components/components.json');
    const stream = openEvents(app.origin);
    try {
      await stream.next('hello', 1);
      await workspace.write('components/components.json', original.replace('"htmlContract": 2,', '"htmlContract": 2'));
      const broken = await stream.next('reload', 1);
      const problem = broken.data.problems.find((p) => p.file === 'components/components.json');
      assert.ok(problem, JSON.stringify(broken.data));
      assert.ok(problem.message.length > 0);
      assert.ok(problem.fix, 'has a fix');
      assert.ok(app.logs.some((line) => line.includes('components/components.json')), app.logs.join('\n'));
      // A page loaded now gets the problem in its first event.
      const late = openEvents(app.origin);
      try {
        assert.ok((await late.next('hello', 1)).data.problems.some((p) => p.file === 'components/components.json'));
      } finally {
        late.close();
      }
      await workspace.write('components/components.json', original);
      const fixed = await stream.next('reload', 2);
      assert.deepEqual(fixed.data.problems, []);
      assert.ok(app.logs.some((line) => line.includes('Problems fixed')), app.logs.join('\n'));
    } finally {
      stream.close();
    }
  });

  test('a JavaScript syntax error names the file and line; the fix recovers', async () => {
    const file = 'components/question/question.js';
    const original = await workspace.read(file);
    const stream = openEvents(app.origin);
    try {
      await stream.next('hello', 1);
      await workspace.write(file, `${original}\nexport const broken = ;\n`);
      const broken = await stream.next('reload', 1);
      const problem = broken.data.problems.find((p) => p.file === file);
      assert.ok(problem, JSON.stringify(broken.data));
      assert.equal(problem.code, 'DEV_MODULE_SYNTAX');
      assert.equal(problem.line, original.split('\n').length + 1);
      assert.match(problem.message, /SyntaxError/);
      assert.doesNotMatch(JSON.stringify(broken.data), new RegExp(workspace.cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no absolute paths');
      await workspace.write(file, original);
      const fixed = await stream.next('reload', 2);
      assert.deepEqual(fixed.data.problems, []);
    } finally {
      stream.close();
    }
  });

  test('local Markdown edits reload; a content error is reported and recovers', async () => {
    const stream = openEvents(app.origin);
    try {
      await stream.next('hello', 1);
      await workspace.replace('content/help.md', '\n---\n', '\n---\n\n## Edited section\n');
      const edited = await stream.next('reload', 1);
      assert.deepEqual(edited.data.files, ['content/help.md']);
      const original = await workspace.read('content/questions.md');
      await workspace.write('content/questions.md', original.replace(/^---\n/, '---\nid: 7 bad id\n'));
      const broken = await stream.next('reload', 2);
      assert.ok(broken.data.problems.some((p) => p.file === 'content/questions.md'), JSON.stringify(broken.data));
      await workspace.write('content/questions.md', original);
      const fixed = await stream.next('reload', 3);
      assert.deepEqual(fixed.data.problems, []);
    } finally {
      stream.close();
    }
  });
});

describe('dev --watch cleanup', () => {
  // Behaviour only (not how the watcher is built), so it holds for any change detector.
  test('close(): streams get bye and end, the port is released, no reload after close, stopped resolves', async () => {
    const workspace = await createWorkspace();
    try {
      const app = await startWatching(workspace);
      const { port } = app.server.address();
      const a = openEvents(app.origin);
      const b = openEvents(app.origin);
      await a.next('hello', 1);
      await b.next('hello', 1);
      assert.equal(app.server.reload.clientCount(), 2);
      // The watcher is live before close: an edit reloads.
      await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* before close */\n`);
      await a.next('reload', 1);
      const generation = app.server.reload.generation();
      const reloadsAfterClose = [];
      app.server.reload.onReload((event) => reloadsAfterClose.push(event));

      const started = Date.now();
      await app.close();
      assert.ok(Date.now() - started < 3000, `close took ${Date.now() - started} ms`);
      await Promise.all([a.endedPromise, b.endedPromise]);
      assert.equal(a.of('bye').length, 1);
      assert.equal(b.of('bye').length, 1);
      assert.equal(app.server.reload.clientCount(), 0);
      await assert.rejects(get(`http://127.0.0.1:${port}`, '/'), 'the port no longer accepts connections');

      // Code and content edits after close (also while watchers are still being released) reload nothing.
      await workspace.write('styles/styles.css', 'body { color: red; }\n');
      await workspace.write('scripts/after-close.js', 'export {};\n');
      await sleep(DEBOUNCE * 3);
      // Releasing fs.watch watchers can take tens of seconds on some macOS hosts (synchronous close);
      // the bound only catches a stop that never completes.
      await within(app.server.stopped, 120_000, () => assert.fail('server.stopped did not resolve within 120 s'));
      await workspace.write('styles/styles.css', 'body { color: blue; }\n');
      await sleep(DEBOUNCE * 3);
      assert.deepEqual(reloadsAfterClose, [], 'no reload after close');
      assert.equal(app.server.reload.generation(), generation);
      assert.equal(a.of('reload').length, 1);
    } finally {
      await workspace.remove();
    }
  });

  test('Ctrl+C on `dev --watch`: open streams end with bye, the process exits promptly and frees the port', async () => {
    const workspace = await createWorkspace();
    const { file } = await writeSiteConfig(workspace.cwd);
    const child = spawn(process.execPath, [CLI, 'dev', '--watch', '--port', '0', '--config', file], { cwd: workspace.cwd, env: { ...process.env, NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal, at: Date.now() })));
    try {
      let output = '';
      const origin = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`dev did not start: ${output}`)), 20_000);
        child.stderr.on('data', (chunk) => (output += chunk));
        child.stdout.on('data', (chunk) => {
          output += chunk;
          const url = /Working files: (http:\/\/127\.0\.0\.1:\d+)\//.exec(output)?.[1];
          if (url && /Press Ctrl\+C/.test(output)) {
            clearTimeout(timer);
            resolve(url);
          }
        });
      });
      const stream = openEvents(origin);
      await stream.next('hello', 1);
      const started = Date.now();
      child.kill('SIGINT');
      const exit = await within(exited, 10_000, () => null);
      assert.ok(exit, `dev --watch still running 10 s after SIGINT: ${output}`);
      assert.equal(exit.code, 0, output);
      assert.ok(exit.at - started < 5000, `exit took ${exit.at - started} ms`);
      await stream.endedPromise;
      assert.equal(stream.of('bye').length, 1);
      await assert.rejects(get(origin, '/'), 'the port is released');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      await workspace.remove();
    }
  });

  test('forced polling (--watch-polling) delivers edits and an editor-style atomic save as one reload each', async () => {
    const workspace = await createWorkspace();
    const app = await startWatching(workspace, { polling: true });
    try {
      assert.ok(app.logs.some((line) => line.includes('code watching: polling (--watch-polling)')), app.logs.join('\n'));
      const stream = openEvents(app.origin);
      await stream.next('hello', 1);
      await workspace.write('scripts/components.js', `${await workspace.read('scripts/components.js')}\n// edited\n`);
      const reload = await stream.next('reload', 1);
      assert.deepEqual(reload.data.files, ['scripts/components.js']);
      // tmp file + rename over the original (what many editors do)
      await workspace.write('styles/styles.css.tmp-1234', `${await workspace.read('styles/styles.css')}\n/* atomic */\n`);
      await rename(workspace.file('styles/styles.css.tmp-1234'), workspace.file('styles/styles.css'));
      const atomic = await stream.next('reload', 2);
      assert.deepEqual(atomic.data.files, ['styles/styles.css']);
      await sleep(DEBOUNCE * 3);
      assert.equal(stream.of('reload').length, 2);
      stream.close();
    } finally {
      await app.close();
      await workspace.remove();
    }
  });
});

describe('code watching mode (resolveWatchPolling)', () => {
  const pick = (args) => {
    const { usePolling, source } = resolveWatchPolling(args);
    return [usePolling, source];
  };

  test('platform default when nothing is set: polling on macOS, native elsewhere', () => {
    assert.deepEqual(pick({ env: {}, platform: 'darwin' }), [true, 'platform']);
    assert.deepEqual(pick({ env: {}, platform: 'linux' }), [false, 'platform']);
    assert.deepEqual(pick({ env: {}, platform: 'win32' }), [false, 'platform']);
  });

  test('every precedence combination: flag > FOLIWAKE_WATCH_POLLING > CHOKIDAR_USEPOLLING > platform', () => {
    const flags = [undefined, true, false];
    const foliwakeValues = [undefined, '1', '0'];
    const chokidarValues = [undefined, '1', '0'];
    for (const platform of ['darwin', 'linux']) {
      for (const option of flags) {
        for (const fw of foliwakeValues) {
          for (const ck of chokidarValues) {
            const env = {};
            if (fw !== undefined) env.FOLIWAKE_WATCH_POLLING = fw;
            if (ck !== undefined) env.CHOKIDAR_USEPOLLING = ck;
            const expected =
              option !== undefined ? [option, 'option'] : fw !== undefined ? [fw === '1', 'env'] : ck !== undefined ? [ck === '1', 'chokidar-env'] : [platform === 'darwin', 'platform'];
            const choice = resolveWatchPolling({ ...(option === undefined ? {} : { option }), env, platform });
            assert.deepEqual([choice.usePolling, choice.source], expected, JSON.stringify({ platform, option, env }));
            const overridden = expected[1] === 'option' ? Object.keys(env).sort() : expected[1] === 'env' ? Object.keys(env).filter((k) => k === 'CHOKIDAR_USEPOLLING') : [];
            assert.deepEqual([...choice.overridden].sort(), overridden, JSON.stringify({ platform, option, env }));
          }
        }
      }
    }
  });

  test('named cases: the flag beats both variables; FOLIWAKE_WATCH_POLLING beats CHOKIDAR_USEPOLLING', () => {
    const both = { FOLIWAKE_WATCH_POLLING: '1', CHOKIDAR_USEPOLLING: 'true' };
    const flag = resolveWatchPolling({ option: false, env: both, platform: 'darwin' });
    assert.equal(flag.usePolling, false);
    assert.match(flag.description, /^native events \(--no-watch-polling; overrides FOLIWAKE_WATCH_POLLING, CHOKIDAR_USEPOLLING\)$/);
    const fw = resolveWatchPolling({ env: { FOLIWAKE_WATCH_POLLING: 'no', CHOKIDAR_USEPOLLING: '1' }, platform: 'linux' });
    assert.deepEqual([fw.usePolling, fw.source], [false, 'env']);
    assert.match(fw.description, /overrides CHOKIDAR_USEPOLLING/);
    // CHOKIDAR_USEPOLLING is read as Chokidar reads it: 0/false off, other non-empty values on.
    assert.equal(resolveWatchPolling({ env: { CHOKIDAR_USEPOLLING: 'on' }, platform: 'linux' }).usePolling, true);
    assert.equal(resolveWatchPolling({ env: { CHOKIDAR_USEPOLLING: 'FALSE' }, platform: 'darwin' }).usePolling, false);
  });

  test('an unrecognised FOLIWAKE_WATCH_POLLING is ignored and reported; the next setting decides', () => {
    const choice = resolveWatchPolling({ env: { FOLIWAKE_WATCH_POLLING: 'maybe' }, platform: 'linux' });
    assert.deepEqual([choice.usePolling, choice.source, choice.invalid], [false, 'platform', 'maybe']);
    const next = resolveWatchPolling({ env: { FOLIWAKE_WATCH_POLLING: 'maybe', CHOKIDAR_USEPOLLING: '1' }, platform: 'linux' });
    assert.deepEqual([next.usePolling, next.source], [true, 'chokidar-env']);
    assert.equal(resolveWatchPolling({ env: { FOLIWAKE_WATCH_POLLING: '' }, platform: 'darwin' }).invalid, undefined);
  });

  test('--watch-polling / --no-watch-polling: dev only, with --watch', async () => {
    assert.equal((await parseDev(['--watch', '--watch-polling']))['watch-polling'], true);
    assert.equal((await parseDev(['--watch', '--no-watch-polling']))['watch-polling'], false);
    await assert.rejects(parseDev(['--watch-polling']), /--watch-polling applies with --watch/);
    await assert.rejects(parseDev(['--no-watch-polling']), /--no-watch-polling applies with --watch/);
    assert.match(helpOf('dev'), /--\[no-\]watch-polling/);
  });
});

describe('code watcher runs the decided mode (real Chokidar)', () => {
  // Chokidar reads CHOKIDAR_USEPOLLING / CHOKIDAR_INTERVAL itself; the decided mode must still win.
  async function withEnv(vars, fn) {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  async function watchAndEdit(usePolling) {
    const workspace = await createWorkspace();
    const changes = [];
    const watcher = createCodeWatcher({ cwd: workspace.cwd, usePolling, pollingIntervalMs: 100, onChange: (files) => changes.push(...files) });
    try {
      await watcher.start();
      const backend = watcher.backend();
      await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* edit */\n`);
      const deadline = Date.now() + 5000;
      while (!changes.includes('styles/styles.css') && Date.now() < deadline) await sleep(50);
      return { backend, detected: changes.includes('styles/styles.css') };
    } finally {
      await watcher.stop();
      await workspace.remove();
    }
  }

  test('polling decided while CHOKIDAR_USEPOLLING=0 and CHOKIDAR_INTERVAL=60000: Chokidar polls (every 100 ms) and sees the edit', async () => {
    const result = await withEnv({ CHOKIDAR_USEPOLLING: '0', CHOKIDAR_INTERVAL: '60000' }, () => watchAndEdit(true));
    assert.deepEqual(result, { backend: 'polling', detected: true });
  });

  test('native decided while CHOKIDAR_USEPOLLING=1: Chokidar runs its native backend', async () => {
    const workspace = await createWorkspace();
    const watcher = createCodeWatcher({ cwd: workspace.cwd, usePolling: false, onChange: () => {} });
    try {
      await withEnv({ CHOKIDAR_USEPOLLING: '1' }, async () => {
        await watcher.start();
        assert.equal(process.env.CHOKIDAR_USEPOLLING, '1', 'the variable is restored for the rest of the process');
      });
      assert.equal(watcher.backend(), 'auto');
    } finally {
      await watcher.stop();
      await workspace.remove();
    }
  });

  test('dev --watch logs the deciding setting: --no-watch-polling over both variables', async () => {
    const workspace = await createWorkspace();
    try {
      await withEnv({ FOLIWAKE_WATCH_POLLING: '1', CHOKIDAR_USEPOLLING: '1' }, async () => {
        const app = await startWatching(workspace, { polling: false });
        try {
          assert.ok(app.logs.some((l) => l.includes('code watching: native events (--no-watch-polling; overrides FOLIWAKE_WATCH_POLLING, CHOKIDAR_USEPOLLING)')), app.logs.join('\n'));
        } finally {
          await app.close();
        }
      });
    } finally {
      await workspace.remove();
    }
  });
});

test('watcher detects edits to opaque editor data', async () => {
  const { EDITOR_FILES, writeEditorFiles } = await import('../publish/editor-fixture.js');
  const workspace = await createWorkspace();
  const changes = [];
  const watcher = createCodeWatcher({
    cwd: workspace.cwd, usePolling: true, pollingIntervalMs: 100,
    onChange: (files) => changes.push(...files),
  });
  try {
    await writeEditorFiles(workspace.cwd);
    await watcher.start();
    for (const [file, bytes] of Object.entries(EDITOR_FILES)) {
      await workspace.write(file, Buffer.concat([bytes, Buffer.from('changed')]));
    }
    const deadline = Date.now() + 5000;
    while (!Object.keys(EDITOR_FILES).every((file) => changes.includes(file)) && Date.now() < deadline) {
      await sleep(50);
    }
    assert.deepEqual([...new Set(changes)].sort(), Object.keys(EDITOR_FILES).sort());
  } finally {
    await watcher.stop();
    await workspace.remove();
  }
});
