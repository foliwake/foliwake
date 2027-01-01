// The acceptance list of the demonstration, against the running container. Each line that is printed is a check that
// passed; the first one that does not stops the run. Nothing printed has a session ID, a token or closed text.
import assert from 'node:assert/strict';

import { browserChecks } from './browser-checks.mjs';
import { COOKIE } from './readers/shared.mjs';
import { changeRight, editPage, liveRelease, preview, publish, rollBack } from './site-steps.mjs';

/** A phrase of each closed block, and of the explanation after it was edited. */
const CLOSED = ['more light at the same shutter speed', 'The front reeds soften first', 'Take one frame at f/4'];
const [EXPLANATION] = CLOSED;
const EDITED = 'as much light as the lens can give';
const INVITATION = 'Members of the club also see';
const PAGE_ID = 'camera-quiz';
const X = 'club.read';
const Y = 'club.gold';

export async function runChecks(container, page) {
  const { askProvider, foliwake, logs, request, restart, waitReady } = container;
  const ADDRESSES = [page, `${page}.plain.html`];
  const open = (role, seconds) => askProvider({ command: 'open', role, seconds }).id;
  const as = (session, headers = {}) => ({
    headers: { ...headers, ...(session && { Cookie: `${COOKIE}=${session}` }) },
  });
  const passed = (what) => console.log(`ok  ${what}`);

  function assertPrivate({ headers }) {
    assert.equal(headers['cache-control'], 'private, no-store');
    for (const name of ['etag', 'cache-tag', 'cdn-cache-control']) assert.equal(headers[name], undefined, name);
  }

  /** HEAD has the status and the length that `got`, the answer to GET, has for the same reader. */
  async function assertHead(address, reader, got) {
    const head = await request(address, { ...reader, method: 'HEAD' });
    assert.deepEqual([head.status, head.headers['content-length']], [200, got.headers['content-length']]);
    assertPrivate(head);
  }

  /** The reader gets the public version at both addresses, by GET and HEAD. */
  async function assertGuest(session, headers) {
    for (const address of ADDRESSES) {
      const got = await request(address, as(session, headers));
      assert.equal(got.status, 200);
      assertPrivate(got);
      assert.ok(got.text.includes(INVITATION));
      for (const phrase of [...CLOSED, EDITED]) assert.ok(!got.text.includes(phrase), phrase);
      await assertHead(address, as(session, headers), got);
    }
  }

  /** The reader gets the full version at both addresses, by GET and HEAD. */
  async function assertMember(session, phrases = CLOSED) {
    for (const address of ADDRESSES) {
      const got = await request(address, as(session));
      assert.equal(got.status, 200);
      assertPrivate(got);
      for (const phrase of phrases) assert.ok(got.text.includes(phrase), phrase);
      assert.ok(!got.text.includes(INVITATION));
      await assertHead(address, as(session), got);
    }
  }

  const member = open('member');
  const reader = open('reader');

  await assertGuest();
  await assertMember(member);
  await assertGuest();
  await assertMember(member);
  await assertMember(member);
  await assertGuest(reader);
  passed('guest, member, guest and back, with a reload: only the member gets the three closed blocks');

  await assertGuest(undefined, { 'If-None-Match': '*', 'If-Modified-Since': new Date().toUTCString() });
  await assertGuest('member');
  await assertGuest(`${member}x`);
  for (const query of ['?version=full', '?role=member', `?access=${X}`]) {
    const { text } = await request(`${page}${query}`);
    assert.ok(!text.includes(EXPLANATION), query);
  }
  passed('no conditional request, address, role name or unknown session opens the full version');

  await browserChecks(container, { page, member, closed: CLOSED });
  passed('in a browser: one request for the document, none for a block that is opened; without JavaScript too');

  const firstRelease = liveRelease(container);
  const publicBefore = (await request(ADDRESSES[1])).text;
  const undo = editPage(container, (text) => text.replace(EXPLANATION, EDITED));
  const reviewed = preview(container);
  const changed = await comparePreview(container, page);
  assert.ok(changed.full.includes(EDITED) && !changed.guest.includes(EDITED));
  await assertMember(member);
  passed('only the closed text changed: the author sees it in the preview, and live is as it was');
  publish(container, [PAGE_ID], reviewed);
  await assertMember(member, [EDITED]);
  await assertGuest();
  assert.equal((await request(ADDRESSES[1])).text, publicBefore);
  rollBack(container, firstRelease);
  await assertMember(member);
  await assertGuest();
  passed('published, the member has the new text and the guest the same bytes; a rollback brings the old text back');
  undo();

  const gold = open('gold');
  const right = changeRight(container, X, Y);
  await assertMember(member);
  await assertGuest(gold);
  right.commit();
  await assertMember(gold);
  await assertGuest(member);
  rollBack(container, firstRelease);
  await assertMember(member);
  await assertGuest(gold);
  passed('another right, released with its pages: the old members lose the full version, until a rollback');
  right.undo();

  const release = liveRelease(container);
  const putBack = editPage(container, (text) => text.replace(/^:::(?:invite|explanation) [\s\S]*?^:::$\n/gm, ''));
  publish(container, [PAGE_ID]);
  const { asked } = askProvider({ command: 'asked' });
  const ordinary = await request(page, as(member));
  assert.equal(ordinary.headers['cache-control'], 'public, max-age=0');
  assert.equal((await request(page, as(member, { 'If-None-Match': ordinary.headers.etag }))).status, 304);
  assert.equal(askProvider({ command: 'asked' }).asked, asked);
  rollBack(container, release);
  await assertMember(member);
  await assertGuest(undefined, { 'If-None-Match': ordinary.headers.etag });
  passed('without closed blocks the page is cached and the provider is not asked; a rollback closes it again');
  putBack();

  const broken = editPage(container, (text) => text.replace(`{access=${X}}`, '{access=club.raed}'));
  assert.equal(foliwake('publish', PAGE_ID).state, 'failed');
  await assertMember(member);
  await assertGuest();
  broken();
  passed('a misspelled mark stops the publication, and live stays as it is');

  await assertEnds({ open, askProvider, assertGuest, assertMember, member });
  passed('sign-out, the end of a membership and a provider that fails: the public version, without a new release');

  for (const address of ['/', '/sitemap.xml']) {
    const { status, text } = await request(address, as(member));
    assert.equal(status, 200, address);
    for (const phrase of CLOSED) assert.ok(!text.includes(phrase), address);
  }
  passed('the home page and the sitemap have no closed text');

  restart();
  await waitReady(2);
  await assertGuest(member);
  await assertMember(open('member'));
  passed('after a restart the site is there, and the sessions of the test provider are not');

  const log = logs();
  for (const secret of [member, reader, gold, ...CLOSED, EDITED]) assert.ok(!log.includes(secret));
  assert.match(log, /\/camera-quiz: public version, the provider failed/);
  passed('the log of the server names the page and the reason, and no session or closed text');
}

/** The page of the preview with its password: the full version, and the guest's. */
async function comparePreview({ previewOrigin, previewPassword, request }, page) {
  const headers = { Authorization: `Basic ${Buffer.from(`preview:${previewPassword}`).toString('base64')}` };
  const [full, guest] = await Promise.all(
    ['', '?version=public'].map((query) => request(`${previewOrigin}${page}${query}`, { headers })),
  );
  assert.deepEqual([full.status, guest.status], [200, 200]);
  return { full: full.text, guest: guest.text };
}

async function assertEnds({ open, askProvider, assertGuest, assertMember, member }) {
  const leaving = open('member');
  await assertMember(leaving);
  askProvider({ command: 'close', id: leaving });
  await assertGuest(leaving);

  const short = open('member', 2);
  await assertMember(short);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  await assertGuest(short);

  askProvider({ command: 'break', broken: true });
  await assertGuest(member);
  askProvider({ command: 'break', broken: false });
  await assertMember(member);
}
