// The removals a page works on (site-removals.ts), without a browser: what goes on while the dialog is closed, and that
// a finished one is never shown again in place of the plan of today.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RemovalServer, failure } from './source-removal-server.js';
import { importSource } from './ts-source.js';

const { SiteRemovals } = await importSource('screens/sources/removal/site-removals.ts');

/** The removals of site `a`, and a wait for what the server of the test does next. */
function page() {
  const server = new RemovalServer();
  const removals = new SiteRemovals(server.requests, 'a');
  const until = async (check) => {
    for (const deadline = Date.now() + 10_000; !check();) {
      assert.ok(Date.now() < deadline, 'it did not happen');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  const isAt = (at) => () => removals.open?.run.view.state.at === at;
  return { server, removals, until, isAt };
}

/** The first request that writes waits until the test answers it. */
function held(server) {
  let answer;
  const answered = new Promise((resolve) => (answer = resolve));
  server.before.remove = [() => answered];
  return answer;
}

test('it goes on while the dialog is closed, and the same run is shown again', async () => {
  const { server, removals, until, isAt } = page();
  const answer = held(server);
  removals.show('drive', 'Old docs');
  await until(isAt('asking'));
  const { run } = removals.open;
  run.confirm();
  await until(isAt('working'));
  removals.hide();
  assert.deepEqual(
    removals.working().map((one) => one.name),
    ['Old docs'],
  );
  removals.show('drive', 'Old docs');
  assert.equal(removals.open.run, run);
  removals.hide();
  answer();
});

test('one that failed behind the closed dialog is not shown again: today’s plan is read', async () => {
  const { server, removals, until, isAt } = page();
  const answer = held(server);
  removals.show('drive', 'drive');
  await until(isAt('asking'));
  const { run } = removals.open;
  run.confirm();
  await until(isAt('working'));
  removals.hide();
  server.before.plan = [
    () => {
      throw failure('SOURCE_STATE_UNREADABLE');
    },
  ];
  server.before.remove = [];
  server.editSettings();
  answer();
  await until(() => run.view.state.at === 'failed');
  assert.deepEqual(removals.working(), []);
  removals.show('drive', 'drive');
  assert.notEqual(removals.open.run, run);
  await until(isAt('asking'));
  assert.equal(removals.open.run.view.state.plan.expect.revision, server.revision);
});

test('a question nobody answered is asked anew, with nothing sent', async () => {
  const { server, removals, until, isAt } = page();
  removals.show('drive', 'drive');
  await until(isAt('asking'));
  const { run } = removals.open;
  removals.hide();
  assert.equal(removals.isStale, false);
  removals.show('drive', 'drive');
  assert.notEqual(removals.open.run, run);
  assert.deepEqual(server.sent, []);
});

test('one whose preview stopped halfway stays while the dialog is closed, and is told once that is over', async () => {
  const { server, removals, until, isAt } = page();
  server.previewStates = ['abandoned'];
  removals.show('drive', 'Old docs');
  await until(isAt('asking'));
  const { run } = removals.open;
  run.confirm();
  await until(isAt('stopped'));
  removals.hide();
  assert.deepEqual([removals.working().map((one) => one.run), removals.isChanging()], [[run], false]);
  removals.show('drive', 'Old docs');
  assert.equal(removals.open.run, run, 'the same one is shown again');
  removals.hide();
  removals.isStale = false; // The page read the settings meanwhile.
  server.recover('failed');
  await until(() => removals.settled().length === 1);
  assert.deepEqual([removals.working(), removals.isStale], [[], true], 'what is left is read again');
});

test('one that never began, closed while another preview is to be finished, is no removal', async () => {
  const { server, removals, until, isAt } = page();
  server.previewStates = ['abandoned'];
  server.accept();
  removals.show('drive', 'Old docs');
  await until(isAt('stopped'));
  const { run } = removals.open;
  removals.hide();
  assert.deepEqual(removals.working(), []);
  removals.show('drive', 'Old docs');
  assert.equal(removals.open.run, run, 'opened again, it is where it was');
  removals.hide();
  server.recover('cancelled');
  await until(() => run.view.state.at === 'asking');
  assert.deepEqual([removals.working(), removals.settled()], [[], []]);
});

test('one that is over stays named until what is left of it was read', async () => {
  const { removals, until, isAt } = page();
  removals.show('drive', 'Old docs');
  await until(isAt('asking'));
  removals.hide();
  assert.deepEqual(removals.settled(), [], 'nothing was sent');
  removals.show('drive', 'Old docs');
  await until(isAt('asking'));
  removals.open.run.confirm();
  await until(isAt('ended'));
  removals.hide();
  assert.deepEqual(removals.settled(), [{ source: 'drive', name: 'Old docs', isOut: true }]);
  removals.forgetSettled();
  assert.deepEqual(removals.settled(), []);
});
