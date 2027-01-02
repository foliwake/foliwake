// The check of a signed page grant alone: which one is valid, for how long, and that nothing else is, a service token
// included. What a page answers to it: test/publish/grant-serving.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { MAX_GRANT_BYTES, createReaderGrantVerifier } from '../../packages/origin/dist/reader-grant.js';
import { createServiceTokenVerifier, parseServiceTokenKeys } from '@foliwake/origin/service-token';
import {
  ISSUER,
  PUBLIC_KEYS,
  RIGHT,
  SITE,
  audienceOf,
  claimsOf,
  forgedHeads,
  grantFor,
  headOf,
  previous,
  reworded,
  serviceTokenFor,
  signed,
  stranger,
  tampered,
} from '../helpers/grant-fixture.js';

const PAGE = '/quiz';
const ADDRESSES = ['/', '/index.plain.html', PAGE, `${PAGE}.plain.html`];
const verify = createReaderGrantVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS });
const check = (grant, path = PAGE, site = SITE) => verify(grant, { site, path });
const VALID = { right: RIGHT, problem: null };
const refusal = (problem) => ({ right: null, problem });

/** A valid grant of exactly `length` characters. */
async function grantOfLength(length) {
  for (const typ of ['JWT', 'JWTs', 'JWTss']) {
    const sign = (pad) => signed({ ...claimsOf(PAGE), pad: 'x'.repeat(pad) }, { header: { typ } });
    let pad = Math.floor(((length - (await sign(0)).length) * 3) / 4) - 2;
    let grant = await sign(pad);
    while (grant.length < length) grant = await sign((pad += 1));
    if (grant.length === length) return grant;
  }
  throw new Error(`no grant of ${length} characters`);
}

/** Runs `work` and counts the signatures that were checked meanwhile. */
async function signatureChecks(work) {
  const counted = mock.method(SubtleCrypto.prototype, 'verify');
  try {
    await work();
    return counted.mock.callCount();
  } finally {
    counted.mock.restore();
  }
}

test('a grant signed with any listed key is valid and names its right', async () => {
  assert.deepEqual(await check(await grantFor(PAGE)), VALID);
  assert.deepEqual(await check(await grantFor(PAGE, { right: 'club.gold' })), { right: 'club.gold', problem: null });
  const old = await signed(claimsOf(PAGE), {
    privateJwk: previous.privateJwk,
    header: { kid: previous.publicJwk.kid },
  });
  assert.deepEqual(await check(old), VALID, 'the other key of a rotation');
  const afterwards = createReaderGrantVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS.slice(0, 1) });
  assert.deepEqual(await afterwards(old, { site: SITE, path: PAGE }), refusal('key'), 'once that key is removed');
});

test('a public key made from an exported private one works, whatever it says of its use', async () => {
  const exported = PUBLIC_KEYS.map((key) => ({ ...key, key_ops: ['sign'], ext: true }));
  const keys = parseServiceTokenKeys(JSON.stringify({ keys: exported }));
  const lenient = createReaderGrantVerifier({ issuer: ISSUER, keys });
  assert.deepEqual(await lenient(await grantFor(PAGE), { site: SITE, path: PAGE }), VALID);
});

test('a wrong key, an unknown or missing kid, and a changed signature or text are refused', async () => {
  const grant = await grantFor(PAGE);
  const claims = claimsOf(PAGE);
  assert.deepEqual(await check(await signed(claims, { privateJwk: stranger.privateJwk })), refusal('signature'));
  assert.deepEqual(await check(await signed(claims, { header: { kid: 'nobody' } })), refusal('key'));
  assert.deepEqual(await check(await signed(claims, { header: { kid: undefined } })), refusal('key'));
  assert.deepEqual(
    await check(await signed(claims, { header: { kid: previous.publicJwk.kid } })),
    refusal('signature'),
  );
  assert.deepEqual(await check(tampered(grant)), refusal('signature'));
  assert.deepEqual(await check(reworded(grant, { ...claims, right: 'club.gold' })), refusal('signature'));
  const one = createReaderGrantVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS.slice(0, 1) });
  const unnamed = await signed(claims, { header: { kid: undefined } });
  assert.deepEqual(await one(unnamed, { site: SITE, path: PAGE }), refusal('key'), 'also when one key is listed');
});

test('only ES256 with a listed key: no other algorithm, no key that comes with the grant', async () => {
  const forged = await forgedHeads(PAGE);
  for (const [name, grant] of Object.entries(forged)) {
    const { right, problem } = await check(grant);
    assert.equal(right, null, name);
    assert.ok(['form', 'key', 'signature'].includes(problem), `${name}: ${problem}`);
  }
  assert.equal(Object.keys(forged).length, 8);
});

test('the times: both limits of each, to the second', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_900_000_000_000 });
  const signedAt = 1_900_000_000;
  const at = async (grant, seconds) => {
    t.mock.timers.setTime(seconds * 1000);
    return (await check(grant)).problem;
  };
  const timed = (iat, exp) => grantFor(PAGE, { iat, exp });
  const ordinary = await timed(signedAt, signedAt + 60);
  assert.equal(await at(ordinary, signedAt + 64.999), null, 'five seconds after its end');
  assert.equal(await at(ordinary, signedAt + 65), 'time');
  assert.equal(await at(ordinary, signedAt - 5), null, 'a clock that is five seconds behind');
  assert.equal(await at(ordinary, signedAt - 5.001), 'time');
  assert.equal(await at(await timed(signedAt, signedAt + 120), signedAt), null);
  assert.equal(await at(await timed(signedAt, signedAt + 121), signedAt), 'time', 'more than 120 seconds');
  assert.equal(
    await at(await timed(signedAt, signedAt + 120), signedAt + 124.999),
    null,
    'the longest life of a grant',
  );
  assert.equal(await at(await timed(signedAt, signedAt + 120), signedAt + 125), 'time');
  assert.equal(await at(await timed(undefined, signedAt + 60), signedAt), 'time', 'no iat');
  assert.equal(await at(await timed(signedAt, undefined), signedAt), 'time', 'no exp');
  assert.equal(await at(await grantFor(PAGE, { nbf: signedAt + 30 }), signedAt), 'time');
});

test('a grant is for one address: every pair of page and plain HTML', async () => {
  for (const granted of ADDRESSES) {
    const grant = await grantFor(granted);
    for (const asked of ADDRESSES) {
      const expected = granted === asked ? VALID : refusal('path');
      assert.deepEqual(await check(grant, asked), expected, `${granted} at ${asked}`);
    }
  }
  assert.deepEqual(await check(await grantFor(undefined)), refusal('path'), 'no path');
  assert.deepEqual(await check(await grantFor([PAGE])), refusal('path'), 'a list of paths');
});

test('another issuer, site or channel, and a list of audiences, are refused', async () => {
  const problemWith = async (claims) => (await check(await grantFor(PAGE, claims))).problem;
  assert.equal(await problemWith({ iss: 'another-app' }), 'issuer');
  assert.equal(await problemWith({ iss: undefined }), 'issuer');
  const other = 'another-site';
  for (const aud of [audienceOf(other), `reader:preview:${SITE}`, 'reader:live:', SITE, `site:${SITE}`, undefined]) {
    assert.equal(await problemWith({ aud }), 'audience', String(aud));
  }
  for (const aud of [[audienceOf(SITE)], [audienceOf(SITE), `site:${SITE}`]]) {
    assert.equal(await problemWith({ aud }), 'audience', JSON.stringify(aud));
  }
  assert.deepEqual(await check(await grantFor(PAGE, { site: other }), PAGE, other), VALID);
});

test('a grant names one right', async () => {
  for (const right of [undefined, null, '', [RIGHT], { name: RIGHT }, true]) {
    assert.deepEqual(await check(await grantFor(PAGE, { right })), refusal('right'), JSON.stringify(right));
  }
});

test('a service token is no grant and a grant is no service token, with one key for both', async () => {
  const opens = createServiceTokenVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS });
  const door = { site: SITE, path: PAGE };
  const token = await serviceTokenFor(PAGE);
  assert.equal(await opens(token, door), true);
  assert.deepEqual(await check(token), refusal('audience'));
  assert.deepEqual(await check(await serviceTokenFor(PAGE, { right: RIGHT })), refusal('audience'));
  assert.equal(await opens(await grantFor(PAGE), door), false);
});

test('what is not one grant of at most 2 KB is refused before any signature is checked', async () => {
  const grant = await grantFor(PAGE);
  const longest = await grantOfLength(MAX_GRANT_BYTES);
  assert.deepEqual(await check(longest), VALID, 'the longest one');
  const unreadable = {
    'one byte more': `${longest}A`,
    'nothing at all': undefined,
    'an empty header': '',
    'the header twice, as Node joins it': `${grant}, ${grant}`,
    'an empty header before it': `, ${grant}`,
    'a list of values': [grant],
    'two parts': grant.split('.').slice(0, 2).join('.'),
    'four parts': `${grant}.e30`,
    'a scheme before it': `Bearer ${grant}`,
    'a head that is no JSON': grant.replace(/^[^.]+/, 'eyJ'),
    'a head that is a list': grant.replace(/^[^.]+/, headOf([])),
    junk: 'x'.repeat(200),
  };
  const checks = await signatureChecks(async () => {
    for (const [name, value] of Object.entries(unreadable)) {
      assert.deepEqual(await check(value), refusal('form'), name);
    }
    const unknownKey = grant.replace(/^[^.]+/, headOf({ alg: 'ES256', kid: 'nobody' }));
    assert.deepEqual(await check(unknownKey), refusal('key'));
  });
  assert.equal(checks, 0);
  assert.equal(await signatureChecks(() => check(grant)), 1, 'the count sees a signature that is checked');
});

test('a verifier needs keys, each with a kid', () => {
  for (const keys of [[], [{ ...PUBLIC_KEYS[0], kid: undefined }]]) {
    assert.throws(() => createReaderGrantVerifier({ issuer: ISSUER, keys }), /non-empty list, each with a kid/);
  }
});
