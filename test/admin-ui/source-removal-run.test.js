// The steps of taking a source out for good, as the dashboard makes them (removal-run.ts), without a browser: what is
// sent and when somebody has to say yes, and how each way ends. The server is made up (source-removal-server.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import { RemovalServer, failure, jobOf, network } from './source-removal-server.js';
import { importSource } from './ts-source.js';

const { RemovalRun } = await importSource('screens/sources/removal/removal-run.ts');
const { isSamePlan } = await importSource('screens/sources/removal/plan-steps.ts');
const { isOwnChange } = await importSource('screens/sources/removal/own-change.ts');

let isClosed = false;
after(() => (isClosed = true));

/** One turn of the loop, so other work and the timeout of a test go on; none after the last test. */
const turn = () => new Promise((resolve) => !isClosed && setImmediate(resolve));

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
    pause: turn,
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

/** A server that took the source out already. */
function stepped() {
  const server = new RemovalServer();
  server.step(server.plan().expect);
  return server;
}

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
    assert.equal(server.sent[1].expected, 'sr_old', 'in place of the preview of the plan, and of no other one');
    assert.equal(server.sent[2].expect.preview, 'sr_of_op_1', 'the preview this run made');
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

  /** The source is out, and the preview after it was made: only the comparison is left. */
  function comparisonLeft() {
    const server = new RemovalServer();
    server.step(server.plan().expect);
    server.madeAfter = server.preview;
    return server;
  }

  for (const [what, server, change] of [
    ['a removal', new RemovalServer(), (one) => one.editSettings()],
    ['a preview', stepped(), (one) => one.editSettings()],
    ['a comparison', comparisonLeft(), (one) => void (one.difference = 'Made from other snapshots.')],
    ['a repair', Object.assign(new RemovalServer(), { lost: ['docs'] }), (one) => one.lost.push('wiki')],
  ]) {
    test(`changed while the question about ${what} was open: nothing is sent, and it is asked again`, async () => {
      const { run, until, yes } = start(server);
      const first = await until('asking');
      change(server);
      await yes();
      const second = await until('asking');
      assert.deepEqual(names(server), []);
      assert.equal(second.again, 'changed');
      assert.notDeepEqual(second.plan, first.plan);
      assert.match(run.view.notice, /That step was not started/);
    });
  }

  test('a yes to a comparison alone never makes a preview', async () => {
    const server = comparisonLeft();
    // Another source is updated after the plan was read, right before core compares.
    server.before.remove = [() => void (server.difference = 'Made from other snapshots.')];
    const { until, yes } = start(server);
    assert.equal((await until('asking')).plan.next, 'remove');
    await yes();
    const asked = await until('asking');
    assert.deepEqual([asked.again, asked.plan.next], ['changed', 'preview']);
    assert.deepEqual(names(server), ['remove']);
  });

  test('which plans are the same one', () => {
    const plan = new RemovalServer().plan();
    const warned = { ...plan, warnings: [{ code: 'SOURCE_REMOVE_INTEGRATION', message: 'Stop it.' }] };
    assert.equal(isSamePlan(plan, structuredClone(plan)), true);
    assert.equal(isSamePlan(warned, plan), true, 'a warning is gone');
    assert.equal(isSamePlan(plan, warned), false, 'a new one was not shown');
    assert.equal(isSamePlan(plan, { ...plan, pages: { ...plan.pages, previewOnly: 9 } }), false);
  });

  test('settings changed by somebody else during the preview: asked before the comparison', async () => {
    const server = new RemovalServer();
    server.before.operation = [() => server.editSettings()];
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
    ['«Update preview»', 'jobs'],
    ['a closed page or the command line', 'operations'],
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

  test('a job the server does not know any more: the run stops, and makes no other one', async () => {
    const server = new RemovalServer();
    server.step(server.plan().expect);
    server.accept(server.jobs);
    server.before.jobs = [() => {}, () => void (server.jobs = [])];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.error.code, 'PREVIEW_FORGOTTEN');
    assert.deepEqual(names(server), []);
  });

  test('somebody else finishes the removal right before the preview is asked for: theirs stays', async () => {
    const server = stepped();
    server.before.preview = [
      () => void Object.assign(server, { preview: 'sr_theirs', madeAfter: 'sr_theirs', checked: true }),
    ];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(server.preview, 'sr_theirs');
    assert.deepEqual(names(server), ['preview'], 'refused, and not sent again');
    assert.equal(run.view.state.outcome, 'waiting');
    assert.equal(run.view.notice, 'The preview changed.');
    assert.deepEqual(run.view.steps, [], 'this run did nothing');
  });

  test('an old question answered after somebody else finished the removal: nothing is sent', async () => {
    const server = new RemovalServer();
    server.step(server.plan().expect);
    const { run, over, until, yes } = start(server);
    await until('asking');
    const theirs = () => {
      Object.assign(server, { preview: 'sr_theirs', madeAfter: 'sr_theirs', checked: true });
    };
    theirs();
    await yes();
    await over;
    assert.equal(server.preview, 'sr_theirs');
    assert.deepEqual(names(server), []);
    assert.equal(run.view.state.outcome, 'waiting');
    assert.deepEqual(run.view.steps, [], 'this run did nothing');
  });

  test('another preview while this one was being made: asked about again', async () => {
    const server = new RemovalServer();
    server.before.operation = [() => void (server.preview = 'sr_theirs')];
    const { until, yes } = start(server);
    await yes();
    const asked = await until('asking');
    assert.deepEqual([asked.again, asked.plan.expect.preview], ['changed', 'sr_theirs']);
    assert.deepEqual(names(server), ['remove', 'preview']);
  });

  for (const [what, broken] of [
    ['a running job without its state', { state: undefined }],
    ['a state nobody knows', { state: 'paused' }],
    ['a job of another site', { site: 'b' }],
    ['a job without an id', { id: '' }],
    ['a result that names no release rightly', { state: 'succeeded', result: { siteRelease: 7 } }],
  ]) {
    test(`a list with ${what} says nothing: no preview is started on it`, async () => {
      const server = new RemovalServer();
      server.step(server.plan().expect);
      const { requests } = server;
      let reads = 0;
      // Gone after a few reads: a run that takes the entry for a preview ends too, and fails here.
      const jobs = async () => ({ operations: (reads += 1) > 3 ? [] : [jobOf(broken)] });
      Object.defineProperty(server, 'requests', { value: { ...requests, jobs } });
      const { run, over, yes } = start(server);
      await yes();
      await over;
      assert.equal(run.view.state.error.code, 'ANSWER_UNUSABLE');
      assert.deepEqual(names(server), []);
    });
  }

  test('its progress is shown, and a read that fails is made again', async () => {
    const server = new RemovalServer();
    server.previewStates = ['running', 'succeeded'];
    server.before.operation = [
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

describe('a preview whose work stopped halfway', { timeout: 20_000 }, () => {
  /** The source is out already, and a preview after it stopped as `state`. */
  function stoppedBefore(state) {
    const server = new RemovalServer();
    server.step(server.plan().expect);
    server.previewStates = [state];
    server.accept();
    server.previewStates = ['running', 'succeeded'];
    return server;
  }

  for (const state of ['abandoned', 'unknown']) {
    test(`${state} while it is waited for: the run says so and goes on only once it is finished`, async () => {
      const server = new RemovalServer();
      server.previewStates = ['running', state];
      const { run, over, until, yes } = start(server);
      await yes();
      const { preview, plan } = await until('stopped');
      assert.deepEqual([preview.id, plan.next], ['op_1', 'preview']);
      assert.deepEqual(names(server), ['remove', 'preview']);
      server.recover('failed');
      const asked = await until('asking');
      assert.deepEqual([asked.again, asked.plan.next], ['closed', 'preview'], 'the plan of now is asked about');
      assert.equal(run.view.notice, 'The preview was not made: A page has no title.');
      assert.deepEqual(names(server), ['remove', 'preview'], 'nothing is started before the yes');
      server.previewStates = ['running', 'succeeded'];
      await yes();
      await over;
      assert.deepEqual(names(server), ['remove', 'preview', 'preview', 'remove']);
      assert.equal(run.view.state.outcome, 'waiting');
    });

    test(`${state} before this run: finished first, with one question after it`, async () => {
      const server = stoppedBefore(state);
      const { states, run, over, until, yes } = start(server);
      await until('stopped');
      assert.ok(!states.some(({ at }) => at === 'asking'), 'nobody is asked before');
      server.recover('failed');
      await yes();
      await over;
      assert.deepEqual(names(server), ['preview', 'remove']);
      assert.equal(run.view.state.outcome, 'waiting');
    });
  }

  test('it was made after all: no other one is made, and the comparison is asked about', async () => {
    const server = new RemovalServer();
    server.previewStates = ['abandoned'];
    const { run, over, until, yes } = start(server);
    await yes();
    await until('stopped');
    server.recover('succeeded');
    const asked = await until('asking');
    assert.deepEqual([asked.again, asked.plan.next], ['closed', 'remove']);
    assert.equal(run.view.notice, 'The preview was made after all.');
    await yes();
    await over;
    assert.deepEqual(names(server), ['remove', 'preview', 'remove']);
  });

  test('while a recovery works on it, it looks as if it ran: the run stays where it is', async () => {
    const server = new RemovalServer();
    server.previewStates = ['abandoned', 'running', 'running', 'abandoned', 'running', 'cancelled'];
    const { states, until, yes } = start(server);
    await yes();
    await until('stopped');
    await until('asking');
    const since = states.findIndex(({ at }) => at === 'stopped');
    assert.deepEqual(
      states.slice(since).map(({ at }) => at),
      ['stopped', 'asking'],
    );
  });

  test('its list could not be read before the question: it is found before another one starts', async () => {
    const server = stoppedBefore('abandoned');
    server.before.operations = [
      () => {
        throw network();
      },
    ];
    const { until, yes } = start(server);
    await yes();
    await until('stopped');
    assert.deepEqual(names(server), []);
  });

  /** The server died after the preview was there, and before its operation ended. */
  function madeButOpen() {
    const server = stoppedBefore('abandoned');
    server.madeAfter = server.preview;
    return server;
  }

  test('its preview is there already, so only the comparison is left: finished first all the same', async () => {
    const server = madeButOpen();
    assert.equal(server.plan().next, 'remove');
    const { over, until, yes } = start(server);
    await until('stopped');
    server.recover('cancelled');
    await yes();
    await over;
    assert.deepEqual(names(server), ['remove']);
  });

  test('it still looks as if it ran when the comparison is agreed to: followed first, until it shows', async () => {
    const server = stepped();
    server.previewStates = ['running', 'running', 'running', 'abandoned'];
    server.accept();
    server.madeAfter = server.preview;
    const { over, run, until, yes } = start(server);
    await yes();
    await until('stopped');
    assert.deepEqual(names(server), [], 'nothing was compared');
    server.recover('cancelled');
    await yes();
    await over;
    assert.deepEqual([names(server), run.view.state.outcome], [['remove'], 'waiting']);
  });

  test('the same, and its list could not be read before the question: found before anything is sent', async () => {
    const server = madeButOpen();
    server.before.operations = [
      () => {
        throw network();
      },
    ];
    const { until, yes } = start(server);
    await yes();
    await until('stopped');
    assert.deepEqual(names(server), []);
  });

  test('the plan is blocked by the work that stopped: it can be finished here', async () => {
    const server = new RemovalServer();
    server.previewStates = ['abandoned'];
    server.accept();
    server.refusals = [{ code: 'SOURCE_REMOVE_UNFINISHED', message: 'Work has not finished.', pages: [], more: 0 }];
    const { until } = start(server);
    await until('stopped');
    server.refusals = [];
    server.recover('cancelled');
    assert.equal((await until('asking')).plan.next, 'remove');
    assert.deepEqual(names(server), []);
  });

  test('two that stopped, one after the other: the second one is the one to finish then', async () => {
    const server = stoppedBefore('abandoned');
    const [second] = server.operations;
    server.previewStates = ['abandoned'];
    const first = server.accept();
    const { states, until } = start(server);
    assert.equal((await until('stopped')).preview.id, first.id);
    server.recover('failed', first);
    while (states.at(-1).preview?.id !== second.id) await turn();
    server.recover('failed', second);
    await until('asking');
  });

  test('its first answer was lost too: the same', async () => {
    const server = new RemovalServer();
    server.previewStates = ['abandoned'];
    server.after.preview = [
      () => {
        throw network();
      },
    ];
    const { until, yes } = start(server);
    await yes();
    await until('stopped');
    server.recover('succeeded');
    assert.equal((await until('asking')).again, 'closed');
    assert.deepEqual(names(server), ['remove', 'preview']);
  });

  test('another one is being made: that one is waited for, for it ends by itself', async () => {
    const server = stoppedBefore('unknown');
    server.before.operations = [
      () => {
        throw network();
      },
    ];
    server.previewStates = ['running', 'running', 'failed'];
    server.accept(server.jobs);
    const { states, run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.error.code, 'PAGE_INVALID', 'how the job ended');
    assert.ok(!states.some(({ at }) => at === 'stopped'));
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

  test('written back for a source that is blocked itself: the run tells both', async () => {
    const server = new RemovalServer();
    server.lost = ['docs'];
    const refusals = [{ code: 'SOURCE_REMOVE_ENABLED', message: 'It is enabled.', pages: [], more: 0 }];
    const { step } = server;
    server.step = (expect) => {
      step.call(server, expect);
      server.refusals = refusals;
    };
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.outcome, 'blocked');
    assert.deepEqual(run.view.steps, ['repair'], 'what the dialog says was done');
  });

  test('ones that show during the removal: asked again', async () => {
    const server = new RemovalServer();
    server.before.operation = [() => void (server.lost = ['docs'])];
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

  test('of the removal of a source the settings did not name: asked again too', async () => {
    const server = new RemovalServer();
    server.inSettings = false;
    server.after.remove = [lose];
    const { until, yes } = start(server);
    await yes();
    assert.equal((await until('asking')).again, 'changed');
    assert.deepEqual(names(server), ['remove']);
  });

  test('of the comparison: it is done, and nothing is asked', async () => {
    const server = new RemovalServer();
    server.step(server.plan().expect);
    server.madeAfter = server.preview;
    server.after.remove = [lose];
    const { run, over, yes } = start(server);
    await yes();
    await over;
    assert.equal(run.view.state.outcome, 'waiting');
    assert.deepEqual(names(server), ['remove']);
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

  test('of the preview: one that is being made is waited for, and nothing is compared without a new yes', async () => {
    const server = new RemovalServer();
    server.previewStates = ['running', 'running', 'succeeded'];
    server.after.preview = [lose];
    const { over, run, until, yes } = start(server);
    await yes();
    const asked = await until('asking');
    assert.equal(asked.again, 'changed', 'it may be somebody else’s');
    assert.deepEqual(names(server), ['remove', 'preview']);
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
  const { jobsIn, operationIn, operationsIn } = await importSource('screens/sources/removal/preview-work.ts');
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
  const compared = { release: 'sr_new', problem: null, checked: true };
  const over = { ...plan, next: 'wait', retired: { at: 'x', by: 'y' }, inSettings: false, preview: compared };
  assert.equal(planIn(over, asked), over);
  for (const release of [null, undefined, '']) {
    const unnamed = { ...over, preview: { ...compared, release } };
    assert.throws(() => planIn(unnamed, asked), /cannot be used/, 'compared with no preview');
    const files = { ...over.files, snapshots: 0, bytes: 0 };
    assert.throws(() => planIn({ ...unnamed, next: 'done', files }, asked), /cannot be used/);
  }
  assert.throws(() => operationIn(jobOf({ kind: 'publish' }), 'a'), /cannot be used/);
  assert.throws(() => operationIn(undefined, 'a'), /cannot be used/);
  assert.throws(() => operationIn(jobOf(), 'a', 'job_2'), /cannot be used/, 'another one than was asked for');
  for (const state of ['paused', undefined, '']) {
    assert.throws(() => operationIn(jobOf({ state }), 'a'), /cannot be used/, 'a state nobody knows');
    assert.throws(() => operationsIn({ operations: [jobOf({ state })] }, 'a'), /cannot be used/);
  }
  assert.deepEqual(operationsIn({ operations: [jobOf({ kind: 'publish' })] }, 'a'), []);
  assert.throws(() => jobsIn({}, 'a'), /cannot be used/);
});
