// The steps of taking a source out for good, as the dashboard makes them (removal-run.ts), without a browser: what is
// sent and when somebody has to say yes, and how each way ends. The server is made up (source-removal-server.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { RemovalServer, failure, jobOf, network } from './source-removal-server.js';
import { importSource } from './ts-source.js';

const { RemovalRun } = await importSource('screens/sources/removal/removal-run.ts');
const { isOwnChange } = await importSource('screens/sources/removal/own-change.ts');

/** A run on the server, with every state it went through. */
function start(server = new RemovalServer()) {
  const states = [];
  const waiting = [];
  const run = new RemovalRun({
    server: server.requests,
    site: 'a',
    source: 'drive',
    changed: () => {
      if (states.at(-1) !== run.view.state) states.push(run.view.state);
      for (const look of waiting.splice(0)) look();
    },
    pause: async () => {},
  });
  const over = run.run();
  const nextChange = () => new Promise((resolve) => waiting.push(resolve));
  /** Waits until the run is in this state; fails when it is over in another one. */
  const until = async (at) => {
    while (run.view.state.at !== at) {
      const isOver = ['ended', 'failed'].includes(run.view.state.at);
      assert.ok(!isOver, `${JSON.stringify(run.view.state)} instead of ${at}`);
      await nextChange();
    }
    return run.view.state;
  };
  /** Agrees to the plan, and waits until the run goes on with it. */
  const yes = async () => {
    const asked = await until('asking');
    run.confirm();
    while (run.view.state === asked) await nextChange();
  };
  return { server, run, states, over, until, yes };
}

const names = (server) => server.sent.map((one) => one.name);

describe('the whole way', () => {
  test('nothing is sent before the yes; then remove, one preview of every page, compare, and the date', async () => {
    const { server, run, over, until, yes } = start();
    const { plan, again } = await until('asking');
    assert.equal(again, null);
    assert.deepEqual(server.sent, []);
    await yes();
    await over;
    assert.deepEqual(names(server), ['remove', 'preview', 'remove']);
    assert.deepEqual(server.sent[0].expect, plan.expect, 'exactly as the shown plan gave it');
    assert.equal(server.sent[2].expect.preview, 'sr_of_job_1', 'the preview this run made');
    assert.deepEqual(run.view.steps, ['remove', 'preview', 'compare']);
    assert.equal(run.view.state.outcome, 'waiting');
    assert.equal(run.view.state.plan.files.removableAfter, '2026-12-27T10:00:00.000Z');
  });

  test('two clicks send one request', async () => {
    const { server, run, over, until } = start();
    await until('asking');
    run.confirm();
    run.confirm();
    await over;
    assert.deepEqual(names(server), ['remove', 'preview', 'remove']);
  });

  test('a blocked plan ends with its refusals, and a yes does nothing', async () => {
    const server = new RemovalServer();
    server.refusals = [{ code: 'SOURCE_REMOVE_PAGES_LIVE', message: '2 pages are live.', pages: [], more: 0 }];
    const { run, over } = start(server);
    await over;
    run.confirm();
    assert.equal(run.view.state.outcome, 'blocked');
    assert.deepEqual(server.sent, []);
  });

  test('another page goes on: what is done is not made again', async () => {
    const server = new RemovalServer();
    server.step(server.plan().expect);
    const { over, yes } = start(server);
    await yes();
    await over;
    assert.deepEqual(names(server), ['preview', 'remove'], 'the source is out already');
    const later = start(server);
    await later.over;
    assert.equal(later.run.view.state.outcome, 'waiting');
    assert.equal(server.sent.length, 2, 'nothing is left to do');
  });

  test('settings that cannot be written end the run: the same step is not sent in circles', async () => {
    const server = new RemovalServer();
    server.isReadOnly = true;
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.outcome, 'incomplete');
    assert.deepEqual(names(server), ['remove']);
  });
});

describe('the yes counts only while nothing but these steps changed the plan', () => {
  for (const code of ['SOURCE_REMOVE_CHANGED', 'CONFIG_CONFLICT']) {
    test(`${code}: the new plan is shown with the reason, and asked about again`, async () => {
      const server = new RemovalServer();
      const refuse = () => {
        server.editSettings();
        throw failure(code, 'It changed.');
      };
      server.before.remove = [refuse];
      const { run, over, until, yes } = start(server);
      const first = await until('asking');
      await yes();
      const second = await until('asking');
      assert.notEqual(second.plan, first.plan);
      assert.equal(second.again, 'changed');
      assert.equal(run.view.notice, 'It changed.');
      assert.equal(server.sent.length, 1);
      await yes();
      await over;
      assert.deepEqual(server.sent[1].expect, second.plan.expect);
    });
  }

  test('settings changed by somebody else during the preview: asked before the comparison', async () => {
    const server = new RemovalServer();
    server.before.jobs = [() => {}, () => server.editSettings()];
    const { run, over, until, yes } = start(server);
    await yes();
    const asked = await until('asking');
    assert.equal(asked.again, 'changed');
    assert.deepEqual(names(server), ['remove', 'preview']);
    await yes();
    await over;
    assert.equal(run.view.state.outcome, 'waiting');
  });

  test('a source that went live or was blocked meanwhile: the plan says why', async () => {
    const server = new RemovalServer();
    const refusals = [{ code: 'SOURCE_REMOVE_PAGES_LIVE', message: '1 page is live.', pages: [], more: 0 }];
    server.before.remove = [() => void (server.refusals = refusals)];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.outcome, 'blocked');
    assert.deepEqual(run.view.state.plan.refusals, refusals);
  });

  test('which changes are its own', () => {
    const server = new RemovalServer();
    const before = server.plan();
    server.step(before.expect);
    const after = server.plan();
    assert.equal(isOwnChange(before, after, 'sr_old'), true, 'the entry left the settings');
    assert.equal(isOwnChange(before, after, 'sr_other'), false, 'another preview');
    assert.equal(isOwnChange(after, { ...after, retired: { at: 'later', by: 'x' } }, 'sr_old'), false);
    assert.equal(isOwnChange(after, { ...after, inSettings: true }, 'sr_old'), false, 'the entry is back');
    const edited = { ...after, expect: { ...after.expect, revision: 'other' } };
    assert.equal(isOwnChange(after, edited, 'sr_old'), false, 'other settings, and no entry left them');
    const lost = { ...after, expect: { ...after.expect, repair: ['docs'] } };
    assert.equal(isOwnChange(after, lost, 'sr_old'), false, 'lost removals');
  });
});

describe('the preview', () => {
  test('one that differs stops the run, and no second one is made', async () => {
    const server = new RemovalServer();
    server.difference = 'The preview does not hold 1 page(s) it should: one.';
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.outcome, 'differs');
    assert.match(run.view.state.plan.preview.problem, /does not hold 1 page/);
    assert.deepEqual(names(server), ['remove', 'preview']);
  });

  for (const [state, code] of [
    ['failed', 'PAGE_INVALID'],
    ['cancelled', 'PREVIEW_CANCELLED'],
  ]) {
    test(`${state}: the run stops and does not make it again`, async () => {
      const server = new RemovalServer();
      server.previewStates = [state];
      const { run, over, yes } = start(server);
      await yes();
      await over;
      assert.equal(run.view.state.at, 'failed');
      assert.equal(run.view.state.error.code, code);
      assert.equal(run.view.preview.state, state);
      assert.deepEqual(names(server), ['remove', 'preview']);
    });
  }

  for (const [where, list] of [
    ['a closed page', 'jobs'],
    ['the command line', 'operations'],
  ]) {
    test(`one that ${where} left running is waited for, not made twice`, async () => {
      const server = new RemovalServer();
      server.step(server.plan().expect);
      server.previewStates = ['running', 'running', 'succeeded'];
      server.accept(server[list]);
      const { run, over, yes } = start(server);
      await yes();
      await over;
      assert.deepEqual(names(server), ['remove']);
      assert.equal(run.view.state.outcome, 'waiting');
    });
  }

  test('a server that was started again does not know it: the plan is asked, no other one is made', async () => {
    const server = new RemovalServer();
    server.before.jobs = [() => {}, () => void (server.jobs = [])];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.error.code, 'PREVIEW_FORGOTTEN');
    assert.deepEqual(names(server), ['remove', 'preview']);
  });

  test('its progress is shown, and a read that fails is made again', async () => {
    const server = new RemovalServer();
    server.previewStates = ['running', 'succeeded'];
    server.before.jobs = [
      () => {},
      () => {
        throw network();
      },
    ];
    const { states, over, yes } = start(server);
    await yes();
    await over;
    const shown = states.filter((one) => one.at === 'working' && one.making).map((one) => one.making.state);
    assert.deepEqual(shown, ['running', 'running', 'succeeded']);
    assert.equal(names(server).filter((name) => name === 'preview').length, 1);
  });
});

describe('lost removals', () => {
  test('they are written back on a yes of their own; the source is asked about anew', async () => {
    const server = new RemovalServer();
    server.lost = ['docs'];
    const { run, over, until, yes } = start(server);
    assert.deepEqual((await until('asking')).plan.expect.repair, ['docs']);
    await yes();
    const next = await until('asking');
    assert.equal(next.again, 'repaired');
    assert.deepEqual(next.plan.expect.repair, []);
    assert.equal(server.retired, null, 'the source itself is where it was');
    assert.deepEqual(server.sent[0].expect.repair, ['docs']);
    assert.deepEqual(run.view.steps, ['repair']);
    await yes();
    await over;
    assert.deepEqual(names(server), ['remove', 'remove', 'preview', 'remove']);
  });

  test('ones that show during the removal: asked again', async () => {
    const server = new RemovalServer();
    server.before.jobs = [() => {}, () => void (server.lost = ['docs'])];
    const { until, yes } = start(server);
    await yes();
    const asked = await until('asking');
    assert.deepEqual([asked.again, asked.plan.expect.repair], ['changed', ['docs']]);
  });
});

describe('an answer that is lost', () => {
  const lose = () => {
    throw network();
  };

  test('of the removal: the plan is read, nothing is sent blindly, and somebody is asked again', async () => {
    const server = new RemovalServer();
    server.after.remove = [lose];
    const { run, until, yes } = start(server);
    await yes();
    const asked = await until('asking');
    assert.deepEqual(names(server), ['remove']);
    assert.equal(asked.plan.retired.at, '2026-12-20T10:00:00.000Z');
    assert.match(run.view.notice, /Nothing was sent twice/);
  });

  test('when the plan does not show the step: the run stops, and does not send it again', async () => {
    const server = new RemovalServer();
    server.before.remove = [lose];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.error.code, 'NETWORK');
    assert.equal(run.view.state.plan.next, 'remove');
    assert.deepEqual(names(server), ['remove']);
  });

  test('of a repair: never a removal in its place', async () => {
    const server = new RemovalServer();
    server.lost = ['docs'];
    server.after.remove = [lose];
    const { until, yes } = start(server);
    await yes();
    assert.equal((await until('asking')).again, 'repaired');
    assert.equal(server.retired, null);
    assert.equal(server.sent.length, 1);
  });

  test('of the preview: the one that is being made is found', async () => {
    const server = new RemovalServer();
    server.after.preview = [lose];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(names(server).filter((name) => name === 'preview').length, 1);
    assert.equal(run.view.state.outcome, 'waiting');
  });

  test('of a preview nobody finds: the run stops', async () => {
    const server = new RemovalServer();
    server.before.preview = [lose];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.at, 'failed');
    assert.deepEqual(names(server), ['remove', 'preview']);
  });

  test('an answer that is no plan is a lost one, and never a removal that is done', async () => {
    const server = new RemovalServer();
    const { requests } = server;
    const cut = { ...requests, remove: async (...args) => void (await requests.remove(...args)) };
    Object.defineProperty(server, 'requests', { value: cut });
    const { until, yes } = start(server);
    await yes();
    assert.equal((await until('asking')).again, 'changed');
    assert.deepEqual(names(server), ['remove']);
  });
});

test('a plan that contradicts itself, or is about another source, is not shown', async () => {
  const { planIn } = await importSource('screens/sources/removal/answers.ts');
  const { jobsIn, startedIn } = await importSource('screens/sources/removal/preview-work.ts');
  const plan = new RemovalServer().plan();
  const asked = { site: 'a', source: 'drive' };
  assert.equal(planIn(plan, asked), plan);
  const wrong = [
    undefined,
    { ...plan, source: 'docs' },
    { ...plan, next: 'done' },
    { ...plan, next: 'blocked' },
    { ...plan, next: 'preview' },
    { ...plan, expect: { ...plan.expect, repair: undefined } },
  ];
  for (const answer of wrong) assert.throws(() => planIn(answer, asked), /cannot be used/);
  assert.throws(() => startedIn({ job: jobOf({ kind: 'publish' }) }, 'a'), /did not say/);
  assert.throws(() => startedIn(undefined, 'a'), /did not say/);
  assert.throws(() => jobsIn({}, 'a'), /cannot be used/);
});
