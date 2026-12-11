// Incremental credential checks of cached pages (lib/incremental.js): a page's cache record names the
// secrets its bytes already passed (keyed digests only), so a later scan checks only the new ones.
// The partial check must answer exactly as the full one: equivalence over pages built to hit every
// form markdownLeaks covers (raw, decoded, split into fragments, YAML and component fields, links),
// including the fail-closed work budget.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { itemCacheRoot, namespaceOf, openItemCache } from '../../../dist/sources/item-cache.js';
import { MAX_DIGESTS, checkPage, secretDigest } from '../../../plugins/google-drive-markdown/dist/lib/incremental.js';
import { CHECKER_VERSION, SCAN_WORK, markdownLeaks } from '../../../plugins/google-drive-markdown/dist/lib/leaks.js';
import { DriveTree, makeDrive, makeOp, makeServiceAccount, openSession, page, scanAll } from './helpers.js';

const salt = new Uint8Array(32).fill(7);
const digestOf = (secret) => secretDigest(salt, secret);

/** A small deterministic generator (the same cases on every run). */
function random(seed) {
  let x = seed;
  return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
}

const SECRETS = [
  'k3yAlphaBetaGamma0123', 'ya29.tokenTOKENtoken-0001-abcdefgh', 'Zm9vYmFyYmF6cXV4cXV1eA==', 'client-secret-XYZ-987654', 'pemLineABCDEFGHIJKLMNOPQRSTUVWX',
];

/** Pages that carry (some of) the secrets in the forms the check covers, or near misses. */
function pages(rand) {
  const pick = () => SECRETS[Math.floor(rand() * SECRETS.length)];
  const split = (s) => {
    const at = 1 + Math.floor(rand() * (s.length - 2));
    return [s.slice(0, at), s.slice(at)];
  };
  const near = (s) => `${s.slice(0, -1)}#`;
  const forms = [
    () => `Plain text ${pick()} here.`,
    () => `Escaped: ${[...pick()].map((c) => `&#${c.charCodeAt(0)};`).join('')}`,
    () => {
      const [a, b] = split(pick());
      return `**${a}**${b}`;
    },
    () => {
      const [a, b] = split(pick());
      return `Start ${a}\n\nAnother paragraph. ${b} end.`;
    },
    () => {
      const [a, b] = split(pick());
      return `- [ ] ${a}\n- [x] ${b}`;
    },
    () => `[link](https://example.test/${pick()})`,
    () => `\`\`\`component\nkind: hero\ntitle: "${pick()}"\n\`\`\``,
    () => {
      const [a, b] = split(pick());
      return `\`\`\`component\nkind: hero\nbody: "*${a}*${b}"\n\`\`\``;
    },
    () => `Near miss ${near(pick())}.`,
    () => `<span>${pick().split('').join('<!-- -->')}</span>`,
    () => 'Nothing to see.',
  ];
  const out = [];
  for (let i = 0; i < 60; i += 1) {
    const body = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => forms[Math.floor(rand() * forms.length)]()).join('\n\n');
    out.push(`---\nid: p${i}\ntitle: Page ${i}\n---\n\n# Page ${i}\n\n${body}\n`);
  }
  return out;
}

/** The secrets in two parts (covered before, new now), in random order. */
function partition(rand, secrets) {
  const a = [];
  const b = [];
  for (const s of secrets) (rand() < 0.5 ? a : b).push(s);
  return [a, b];
}

describe('incremental credential checks', () => {
  test('equivalence: checking the covered secrets, then the new ones with the budget left, answers as the full check', () => {
    const rand = random(42);
    let leaky = 0;
    let exhausted = 0;
    for (const text of pages(rand)) {
      const fullWork = { work: SCAN_WORK };
      markdownLeaks(text, SECRETS, fullWork);
      const spent = SCAN_WORK - fullWork.work;
      // Budgets around what a clean full check spends, so the fail-closed edge is crossed both ways.
      for (const limit of [SCAN_WORK, spent + 1, spent, Math.max(0, spent - 1), Math.floor(spent / 2), 1]) {
        const [covered, fresh] = partition(rand, SECRETS);
        const full = markdownLeaks(text, SECRETS, { work: limit });
        const budget = { work: limit };
        const partial = markdownLeaks(text, covered, budget) || markdownLeaks(text, fresh, budget);
        assert.equal(partial, full, `${JSON.stringify(text)} limit ${limit} covered ${covered.length}`);
        if (full && limit === SCAN_WORK) leaky += 1;
        if (full && limit < spent) exhausted += 1;
      }
    }
    assert.ok(leaky > 10 && exhausted > 10, `both kinds of positive cases are exercised (${leaky} leaky, ${exhausted} exhausted)`);
  });

  test('equivalence through checkPage: a record from an earlier secret set, then the current set', () => {
    const rand = random(7);
    for (const text of pages(rand)) {
      const [before, added] = partition(rand, SECRETS);
      const earlier = checkPage(text, before, digestOf, null);
      const full = checkPage(text, SECRETS, digestOf, null);
      if (earlier.leaked) continue; // a page that failed is never recorded
      const now = checkPage(text, SECRETS, digestOf, { ...earlier.record });
      assert.equal(now.leaked, full.leaked, JSON.stringify(text));
      if (!now.leaked) assert.equal(now.mode, added.length === 0 ? 'unchanged' : 'incremental');
    }
  });

  test('modes: a download is checked in full; covered secrets are not checked again; a new clean secret alone is checked', () => {
    const text = page('lesson', 'Lesson', 'Nothing secret.');
    const first = checkPage(text, SECRETS.slice(0, 3), digestOf, null);
    assert.equal(first.mode, 'full');
    assert.equal(first.record.checker, CHECKER_VERSION);
    const same = checkPage(text, SECRETS.slice(0, 3), digestOf, first.record);
    assert.deepEqual([same.mode, same.leaked, same.record], ['unchanged', false, null], 'nothing checked, the stored record stays');
    const next = checkPage(text, [...SECRETS.slice(0, 3), 'ya29.next-session-token-000000000'], digestOf, first.record);
    assert.deepEqual([next.mode, next.leaked, next.record], ['incremental', false, null], 'the stored record stays');
    const later = checkPage(text, [...SECRETS.slice(0, 3), 'ya29.later-session-token-11111111'], digestOf, first.record);
    assert.deepEqual([later.mode, later.leaked], ['incremental', false], 'the next session checks only its own new secret');
  });

  test('a new secret the cached page carries is found (the full check decides), and nothing is recorded', () => {
    const token = 'ya29.next-session-token-000000000';
    const text = page('lesson', 'Lesson', `Pasted: ${token}`);
    const first = checkPage(text, SECRETS.slice(0, 3), digestOf, null);
    assert.equal(first.leaked, false);
    const next = checkPage(text, [...SECRETS.slice(0, 3), token], digestOf, first.record);
    assert.deepEqual([next.leaked, next.mode, next.record], [true, 'full', null]);
  });

  test('another checker version, a malformed or oversized record, or another salt means a full check', () => {
    const text = page('lesson', 'Lesson', 'Nothing secret.');
    const { record } = checkPage(text, SECRETS, digestOf, null);
    for (const meta of [
      { ...record, checker: 'gdm-leaks-0' },
      { ...record, checkWork: -1 },
      { ...record, checkWork: SCAN_WORK + 1 },
      { ...record, checkedWith: 'not-a-digest' },
      { ...record, checkedWith: Array.from({ length: MAX_DIGESTS + 1 }, (_, i) => String(i).padStart(32, '0')).join(',') },
      { checker: CHECKER_VERSION },
    ]) assert.equal(checkPage(text, SECRETS, digestOf, meta).mode, 'full', JSON.stringify(meta).slice(0, 80));
    const otherSalt = (secret) => secretDigest(new Uint8Array(32).fill(9), secret);
    assert.equal(checkPage(text, SECRETS, otherSalt, record).mode, 'full', 'no digest matches under another salt');
  });

  test('equivalence with overlapping secrets and a secret inside another', () => {
    const long = 'abcdefghijKLMNOP1234';
    const inner = 'KLMNOP1234';
    const overlapping = 'P1234zyxwv98765';
    const secrets = [long, inner, overlapping];
    const texts = [
      `Only the inner one: ${inner}.`,
      `The long one: ${long}.`,
      `Overlapping run: abcdefghijKLMNOP1234zyxwv98765.`,
      `Split: **KLMNOP**1234 and zyxwv98765 apart.`,
      `Pieces in any order: P1234\n\n- zyxwv\n- 98765`,
      `Near misses: abcdefghijKLMNOP123 and P1234zyxwv9876.`,
    ];
    const orders = [[[long], [inner, overlapping]], [[inner], [long, overlapping]], [[overlapping, long], [inner]], [[], secrets], [secrets, []]];
    for (const text of texts) {
      const full = markdownLeaks(text, secrets);
      for (const [covered, fresh] of orders) {
        const budget = { work: SCAN_WORK };
        assert.equal(markdownLeaks(text, covered, budget) || markdownLeaks(text, fresh, budget), full, `${text} / ${covered}`);
        const record = checkPage(text, covered, digestOf, null);
        if (!record.leaked) assert.equal(checkPage(text, secrets, digestOf, record.record).leaked, full, `${text} via checkPage`);
      }
    }
    // The inner secret is new: a page that passed the long one alone still carries it.
    const passed = checkPage(`Only the inner one: ${inner}.`, [overlapping], digestOf, null);
    assert.equal(checkPage(`Only the inner one: ${inner}.`, [overlapping, inner], digestOf, passed.record).leaked, true);
  });

  test('covered work that leaves too little budget for the new secrets falls back to the full check', () => {
    const text = page('lesson', 'Lesson', 'Some text, split into a few **fragments** and *pieces*.');
    const { record } = checkPage(text, SECRETS.slice(0, 2), digestOf, null);
    // A record whose spent work leaves no room: the partial check of the new secrets runs out of budget.
    const stale = { ...record, checkWork: SCAN_WORK };
    const now = checkPage(text, SECRETS, digestOf, stale);
    assert.deepEqual([now.leaked, now.mode], [false, 'full'], 'decided by the full check, clean');
    const exact = { work: SCAN_WORK };
    markdownLeaks(text, SECRETS, exact);
    assert.equal(now.record.checkWork, SCAN_WORK - exact.work, 'a new record with the work the full check spent');
  });

  test('a record of MAX_DIGESTS digests with the entry\'s other fields fits the item cache\'s metadata bound', () => {
    const many = Array.from({ length: MAX_DIGESTS }, (_, i) => `secret-number-${i}-${'x'.repeat(12)}`);
    const { record } = checkPage('Nothing.', many, digestOf, null);
    assert.ok(record !== null);
    const meta = { nativeId: 'a-long-page-id-of-the-lesson', sha256: 'f'.repeat(64), md5: 'f'.repeat(32), headRevision: 'r'.repeat(60), size: 123456, ...record };
    assert.ok(Buffer.byteLength(JSON.stringify(meta)) <= 4096, `${Buffer.byteLength(JSON.stringify(meta))} bytes`);
    assert.equal(checkPage('Nothing.', [...many, 'one-more-secret-value'], digestOf, null).record, null, 'over the bound: no record');
  });

  test('a record holds keyed digests only, never a secret or a part of one', () => {
    const { record } = checkPage(page('lesson', 'Lesson', 'x'), SECRETS, digestOf, null);
    const stored = JSON.stringify(record);
    for (const secret of SECRETS) for (let i = 0; i + 8 <= secret.length; i += 4) assert.ok(!stored.includes(secret.slice(i, i + 8)), secret);
    for (const digest of record.checkedWith.split(',')) assert.match(digest, /^[0-9a-f]{32}$/);
  });
});

describe('incremental credential checks in the connector', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-gdm-checks-'));
  after(() => rmSync(stateDir, { recursive: true, force: true }));
  const versions = { packageVersion: '0.1.0', normalizationVersion: 'google-drive-markdown/1' };
  const scope = { stateDir, sourceId: 'lessons', plugin: 'google-drive-markdown', ...versions, configDigest: 'cfg', access: 'ac' };
  const open = (version) => openItemCache(scope, version, () => false);

  test('each session\'s new token: cached pages are checked for it alone and keep their fingerprints; a page carrying it loses its own', async () => {
    const sa = makeServiceAccount();
    const tree = new DriveTree({
      'index.md': page('home', 'Home'),
      'a/one.md': page('one', 'One'),
      'a/two.md': page('two', 'Two'),
      // The fake issues ya29.fixture-drive-token-<n>-x… in order: the third session's token.
      'a/three.md': page('three', 'Three', `Pasted: ya29.fixture-drive-token-3-${'x'.repeat(20)}`),
    });
    const drive = makeDrive(tree, sa); // one fake Google for every session: a new token each time
    const scan = async () => {
      const { session, sessionLogs } = await openSession({ tree, sa, openItemCache: open });
      const { op, logs } = makeOp(drive.fetch);
      const { items } = await scanAll(session, op);
      return { items, logs: [...logs, ...sessionLogs] };
    };
    const first = await scan();
    assert.ok(first.logs.some((l) => l.includes('credential checks: 4 full, 0 of new secrets only')), first.logs.join('\n'));
    const second = await scan();
    assert.ok(second.logs.some((l) => l.includes('credential checks: 0 full, 4 of new secrets only')), second.logs.join('\n'));
    assert.deepEqual(second.items.map((i) => [i.nativeId, i.fingerprint]), first.items.map((i) => [i.nativeId, i.fingerprint]));
    assert.ok(second.items.every((i) => i.fingerprint !== null));
    const third = await scan();
    assert.equal(third.items.find((i) => i.nativeId === 'three').fingerprint, null, 'the cached page carries this session\'s token');
    assert.ok(third.items.filter((i) => i.nativeId !== 'three').every((i) => i.fingerprint !== null));
    assert.ok(third.logs.some((l) => l.includes('credential checks: 1 full, 3 of new secrets only')), third.logs.join('\n'));

    // Nothing on disk holds a secret: neither the tokens issued nor a part of the key.
    const dir = path.join(itemCacheRoot(stateDir, 'lessons'), namespaceOf(scope, 'gdm-markdown-1'));
    const disk = (await Promise.all((await readdir(dir)).map((f) => readFile(path.join(dir, f), 'latin1')))).join('\n');
    const keyLines = sa.key.private_key.split('\n').filter((l) => l.length > 20 && !l.startsWith('-----'));
    for (const secret of [...drive.tokens().slice(0, 2), sa.key.private_key_id, ...keyLines]) assert.ok(!disk.includes(secret), 'no secret in the cache');
    assert.ok(disk.includes(`"checker":"${CHECKER_VERSION}"`));
  });
});
