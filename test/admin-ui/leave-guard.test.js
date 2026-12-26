// The question before unsaved work is left (admin-ui/src/shell/leave-guard.ts): it says what is held at each moment, and
// asks once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { LeaveGuard } = await importSource('shell/leave-guard.ts');
const turn = () => new Promise((resolve) => setImmediate(resolve));
const textsOf = (guard) => guard.question?.texts ?? null;

function guardWith(...texts) {
  const guard = new LeaveGuard();
  const calls = [];
  const release = texts.map((text) => guard.hold(text, { text, onLeave: () => calls.push(text) }));
  return { guard, calls, release, proceed: () => calls.push('left') };
}

test('nothing held: it leaves at once', () => {
  const { guard, calls, proceed } = guardWith();
  guard.leave(proceed);
  assert.deepEqual([calls, guard.question], [['left'], null]);
});

test('everything held is said, each text once, and an answer ends all of it before the way goes on', () => {
  const { guard, calls, proceed } = guardWith('typed', 'chosen');
  guard.hold('again', { text: 'typed' });
  guard.leave(proceed);
  assert.deepEqual(textsOf(guard), ['typed', 'chosen']);
  guard.question.proceed();
  assert.deepEqual([calls, guard.isHeld, guard.question], [['typed', 'chosen', 'left'], false, null]);
});

test('one hold is left alone; the others stay', () => {
  const { guard, calls, proceed } = guardWith('typed', 'chosen');
  guard.leave(proceed, 'chosen');
  assert.deepEqual(textsOf(guard), ['chosen']);
  guard.question.proceed();
  assert.deepEqual([calls, guard.isHeld], [['chosen', 'left'], true]);
});

test('staying changes nothing, and what is held later opens no question by itself', async () => {
  const { guard, calls, proceed } = guardWith('typed');
  guard.leave(proceed);
  guard.question.stay();
  guard.hold('more', { text: 'more' });
  await turn();
  assert.deepEqual([calls, guard.question, guard.isHeld], [[], null, true]);
});

test('a change that is sent while the question is open: the question says so', async () => {
  const { guard, calls, release, proceed } = guardWith('not sent');
  guard.leave(proceed);
  release[0]();
  guard.hold('change', { text: 'sent' });
  await turn();
  assert.deepEqual(textsOf(guard), ['sent']);
  guard.question.proceed();
  assert.deepEqual(calls, ['left'], 'what is not held any more is not ended');
});

test('when nothing is held any more the question is over, and the way goes on once', async () => {
  const { guard, calls, release, proceed } = guardWith('sending');
  guard.leave(proceed);
  const { question } = guard;
  release[0]();
  await turn();
  assert.deepEqual([calls, guard.question], [['left'], null]);
  question.proceed();
  assert.deepEqual(calls, ['left']);
});

test('an answer to a question that was replaced meanwhile does nothing', async () => {
  const { guard, calls, release, proceed } = guardWith('not sent', 'typed');
  guard.leave(proceed);
  const first = guard.question;
  release[0]();
  guard.hold('change', { text: 'sent' });
  await turn();
  first.proceed();
  first.stay();
  assert.deepEqual([calls, textsOf(guard)], [[], ['typed', 'sent']]);

  guard.leave(() => calls.push('elsewhere'), 'change');
  const second = guard.question;
  guard.leave(proceed);
  second.proceed();
  assert.deepEqual([calls, textsOf(guard)], [[], ['typed', 'sent']]);
  guard.question.proceed();
  assert.deepEqual(calls, ['typed', 'left']);
});
