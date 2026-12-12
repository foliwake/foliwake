// assembledFrom answers exactly as the version before the speed-up (content-path speed work,
// 2026-11-13: the end of the secret a fragment may start with is scanned only as far as the
// fragment is long, and "the fragment occurs in the secret" is the native search). The reference
// below is that earlier version, kept verbatim as the oracle; random small alphabets make overlaps,
// repeats and whole-fragment chains frequent.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assembledFrom } from '../../../plugins/google-drive-markdown/dist/lib/leaks.js';

function prefixFunction(text) {
  const pi = new Int32Array(text.length);
  for (let i = 1, k = 0; i < text.length; i += 1) {
    while (k > 0 && text[i] !== text[k]) k = pi[k - 1];
    if (text[i] === text[k]) k += 1;
    pi[i] = k;
  }
  return pi;
}

function overlaps(left, right, pi = prefixFunction(right)) {
  let q = 0;
  let contains = false;
  for (let i = 0; i < left.length; i += 1) {
    if (q === right.length) q = pi[q - 1];
    while (q > 0 && left[i] !== right[q]) q = pi[q - 1];
    if (left[i] === right[q]) q += 1;
    if (q === right.length) contains = true;
  }
  const lengths = [];
  for (; q > 0; q = pi[q - 1]) lengths.push(q);
  return { contains, lengths };
}

/** The earlier assembledFrom, unchanged. */
function reference(secret, fragments, budget = { work: Number.POSITIVE_INFINITY }) {
  const n = secret.length;
  if (n === 0) return false;
  budget.work -= 2 * n;
  if (budget.work < 0) return true;
  const pi = prefixFunction(secret);
  const reach = new Uint8Array(n + 1);
  const tail = new Uint8Array(n + 1);
  const whole = [];
  for (const piece of fragments) {
    budget.work -= 4 * piece.length + 2 * n;
    if (budget.work < 0) return true;
    const ending = overlaps(piece, secret, pi);
    if (ending.contains) return true;
    for (const k of ending.lengths) reach[k] = 1;
    const starting = overlaps(secret, piece);
    for (const k of starting.lengths) tail[n - k] = 1;
    if (piece.length < n && starting.contains) whole.push(piece);
  }
  for (let i = 1; i <= n; i += 1) {
    if (!reach[i]) continue;
    if (i === n || tail[i]) return true;
    for (const piece of whole) {
      if (i + piece.length > n) continue;
      budget.work -= piece.length;
      if (budget.work < 0) return true;
      if (secret.startsWith(piece, i)) reach[i + piece.length] = 1;
    }
  }
  return false;
}

/** A small deterministic generator (no Math.random: a failure is reproducible from its seed). */
function generator(seed) {
  let x = seed >>> 0;
  return (n) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return x % n;
  };
}

test('assembledFrom equals the earlier version on 20 000 random secrets and fragment sets, budgets included', () => {
  for (let seed = 1; seed <= 20_000; seed += 1) {
    const next = generator(seed);
    const alphabet = 'ab'.slice(0, 1 + next(2)) + 'cd'.slice(0, next(3));
    const word = (max) => Array.from({ length: 1 + next(max) }, () => alphabet[next(alphabet.length)]).join('');
    const secret = word(14);
    const fragments = Array.from({ length: 1 + next(6) }, () => (next(4) === 0 ? secret.slice(next(secret.length)) || word(3) : word(next(2) ? 4 : 18)));
    const work = next(3) === 0 ? 20 + next(200) : Number.POSITIVE_INFINITY;
    const before = { work };
    const after = { work };
    assert.equal(assembledFrom(secret, fragments, after), reference(secret, fragments, before), `seed ${seed}: ${JSON.stringify({ secret, fragments, work })}`);
    assert.equal(after.work, before.work, `seed ${seed}: the same work is charged`);
  }
});

/** Both versions: the same answer and the same budget left. */
function same(secret, fragments, work = Number.POSITIVE_INFINITY) {
  const before = { work };
  const after = { work };
  const answer = assembledFrom(secret, fragments, after);
  assert.equal(answer, reference(secret, fragments, before), JSON.stringify({ secret, fragments, work }));
  assert.equal(after.work, before.work, `budget left: ${JSON.stringify({ secret, fragments, work })}`);
  return answer;
}

test('explicit cases: interior whole fragment, repeated borders, fragment lengths around the secret, a secret inside one fragment', () => {
  assert.equal(same('abcdefghi', ['xxabc', 'def', 'ghiyy']), true, 'only the middle fragment is whole');
  assert.equal(same('abcdefghi', ['xxabc', 'xdef', 'ghiyy']), false, 'a middle piece that is not a whole fragment');
  assert.equal(same('abababa', ['xxaba', 'ba', 'bayy']), true, 'repeated borders');
  assert.equal(same('abababa', ['xxab', 'ab', 'bayy']), true, 'a whole fragment may repeat, and its start can end the secret');
  assert.equal(same('abababa', ['xxab', 'ba']), true, 'a short border plus a repeated whole fragment');
  assert.equal(same('abababa', ['xxab', 'bb']), false, 'no way to continue after the border');
  assert.equal(same('abababa', ['ababab', 'a']), true, 'every border length counts');
  assert.equal(same('abcdef', ['bcdef']), false, 'length n-1, a suffix only');
  assert.equal(same('abcdef', ['xabcde', 'fy']), true, 'length n, end + start');
  assert.equal(same('abcdef', ['abcdef']), true, 'length n, the secret itself');
  assert.equal(same('abcdef', ['abcdefx']), true, 'length n+1');
  assert.equal(same('abcdef', ['xabcdef', 'zz']), true, 'length n+1, at the end');
  assert.equal(same('abcdef', ['zzz', 'yyabcdefyy']), true, 'the whole secret inside one fragment');
});

test('explicit cases: case, surrogate pairs split between fragments, empty secret and empty fragments', () => {
  assert.equal(same('ABCDEF', ['abcdef', 'xxABC', 'def']), false, 'exact code units: case differs');
  const smile = '\u{1F600}';
  const secret = `ab${smile}cd`;
  assert.equal(same(secret, [`xxab${smile[0]}`, `${smile[1]}cdyy`]), true, 'a surrogate pair split between two fragments joins');
  assert.equal(same(secret, [`xxab${smile[1]}`, `${smile[0]}cdyy`]), false, 'halves in the wrong order do not');
  assert.equal(same('', ['abc']), false);
  assert.equal(same('abc', []), false);
});

test('budgets just below, at and above every charge give the same answer and the same remainder; consecutive calls share one budget', () => {
  const cases = [
    ['abcdef', ['ef', 'zzab', 'cd']],
    ['abcdefghi', ['xxabc', 'def', 'ghiyy']],
    ['abababa', ['xxaba', 'ba', 'bayy']],
    ['abcdef', ['nothing', 'here']],
  ];
  for (const [secret, fragments] of cases) {
    // An upper bound of everything one call can charge: the secret, each fragment, each whole-fragment step.
    const total = 2 * secret.length + fragments.reduce((sum, f) => sum + 4 * f.length + 2 * secret.length + secret.length * f.length, 0);
    for (let work = 0; work <= total + 3; work += 1) same(secret, fragments, work);
  }
  for (let work = 0; work <= 160; work += 1) {
    const now = { work };
    const was = { work };
    for (const [secret, fragments] of cases) assert.equal(assembledFrom(secret, fragments, now), reference(secret, fragments, was), `shared budget ${work}`);
    assert.equal(now.work, was.work);
  }
});
