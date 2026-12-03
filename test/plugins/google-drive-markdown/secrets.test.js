// Constituent service-account secrets are
// registered before any request and never reach page content, names, titles,
// diagnostics or logs; files without a verifiable Drive checksum are refused
// (fail closed) instead of being returned under an unverified revision.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DriveTree, PNG, makeOp, makeServiceAccount, openSession, page, readPage, scanAll, settingsFor, validators, ok } from './helpers.js';

const pemLines = (sa) => sa.key.private_key.split('\n').filter((l) => l.length >= 40 && !l.startsWith('-----'));

/** Every string a test can see from a session: results, diagnostics and log lines. */
const exposed = (...values) => JSON.stringify(values);
function assertNoSecret(sa, text) {
  for (const secret of [sa.key.private_key, sa.key.private_key_id, ...pemLines(sa)]) assert.ok(!text.includes(secret), 'a constituent secret leaked');
}

describe('constituent service-account secrets', () => {
  test('the decoded private key, its PEM lines and the key ID are registered with the engine before any request', async () => {
    const sa = makeServiceAccount();
    const { registered, drive } = await openSession({ tree: new DriveTree(), sa });
    assert.equal(drive.requests.length, 0);
    for (const value of [sa.json, sa.key.private_key, sa.key.private_key_id, ...pemLines(sa), sa.key.private_key.replace(/\n/g, '\\n')]) assert.ok(registered.has(value), `${value.slice(0, 12)}… registered`);
  });

  test('a page that carries the key (a PEM pasted into a code block, the JSON key, or Markdown-escaped lines) is SOURCE_INVALID_OUTPUT, tied to its page id, without the secret', async () => {
    const sa = makeServiceAccount();
    const line = pemLines(sa).find((l) => /[+/]/.test(l)) ?? pemLines(sa)[0];
    const tree = new DriveTree({
      'pem.md': page('pem', 'PEM', `\`\`\`\n${sa.key.private_key}\n\`\`\``),
      'json.md': page('json', 'JSON', `\`\`\`json\n${sa.json}\n\`\`\``),
      'escaped.md': page('escaped', 'Escaped', `Key line: ${line.replace(/([+/])/g, '\\$1')}`),
      'kid.md': page('kid', 'Key id', `The key id is ${sa.key.private_key_id}.`),
      'fine.md': page('fine', 'Fine'),
    });
    const { session, drive, sessionLogs } = await openSession({ tree, sa });
    const { op, logs } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const results = [];
    for (const item of items) {
      const r = await readPage(session, handle, item, op);
      results.push(r);
      if (item.nativeId === 'fine') assert.equal(r.kind, 'ready');
      else {
        assert.equal(r.kind, 'error', item.nativeId);
        assert.equal(r.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
        assert.equal(r.diagnostic.nativeId, item.nativeId, 'tied to the page');
        assert.match(r.diagnostic.message, /contains a credential value of this source/);
      }
    }
    assert.deepEqual(items.map((i) => i.nativeId).sort(), ['escaped', 'fine', 'json', 'kid', 'pem']);
    assertNoSecret(sa, exposed(items, results.map((r) => (r.kind === 'ready' ? { ...r, markdown: Buffer.from(r.markdown).toString() } : r)), logs, sessionLogs));
  });

  test('a file or folder name containing the key ID never reaches native ids, titles, diagnostics or logs; such a Markdown file is a page error', async () => {
    const sa = makeServiceAccount();
    const kid = sa.key.private_key_id;
    const tree = new DriveTree({
      [`notes-${kid}.md`]: page('notes', 'Notes'),
      [`img-${kid}.png`]: PNG,
      [`dir-${kid}/inner.md`]: page('inner', 'Inner'),
      'fine.md': page('fine', 'Fine'),
    });
    const { session, drive, sessionLogs } = await openSession({ tree, sa });
    const { op, logs } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const secretItem = items.find((i) => i.nativeId.startsWith('file:secret-name-'));
    assert.ok(secretItem, JSON.stringify(items));
    assert.equal(secretItem.title, undefined);
    const r = ok(validators.validatePageResult(await session.readPage({ scanId: handle.scanId, nativeId: secretItem.nativeId, pageId: 'file-secret-name-0a1b2c3d4e', expectedRevision: secretItem.revision }, op), { nativeId: secretItem.nativeId, pageId: 'file-secret-name-0a1b2c3d4e' }), 'readPage');
    assert.equal(r.kind, 'error');
    assert.equal(r.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
    assert.equal(r.diagnostic.origin, null);
    assert.ok(!items.some((i) => i.nativeId === 'inner'), 'a folder with a secret name is not entered');
    assert.ok(logs.some((l) => /its name contains a credential value of this source/.test(l)), logs.join('\n'));
    assertNoSecret(sa, exposed(items, r, logs, sessionLogs));
  });

  test('a subfolder setting that names the key ID is refused when the session is created (it would be part of the binding)', async () => {
    const sa = makeServiceAccount();
    await assert.rejects(openSession({ tree: new DriveTree({ 'a.md': page('a', 'A') }), sa, settings: settingsFor({ subfolder: `x-${sa.key.private_key_id}` }) }), (error) => {
      assert.equal(error.code, 'SOURCE_CONFIG_INVALID');
      assert.match(error.message, /settings\.subfolder contains credential material/);
      assertNoSecret(sa, `${error.message} ${error.fix}`);
      return true;
    });
  });
});

describe('files without a verifiable checksum are refused (fail closed)', () => {
  test('a Markdown file without md5Checksum is a page error, never downloaded; an image without one is a readMedia error', async () => {
    const tree = new DriveTree({ 'a.md': page('a', 'A', '![x](x.png)'), 'b.md': page('b', 'B'), 'x.png': PNG });
    tree.files[tree.idOf('b.md')].md5 = null;
    tree.files[tree.idOf('x.png')].md5 = null;
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const b = items.find((i) => i.nativeId === 'file:b.md');
    assert.ok(b);
    assert.equal(b.revision, null, 'no unverified revision is claimed');
    const rb = await readPage(session, handle, b, op, 'file-b-md-0a1b2c3d4e');
    assert.equal(rb.kind, 'error');
    assert.equal(rb.diagnostic.code, 'SOURCE_UNSUPPORTED');
    assert.match(rb.diagnostic.message, /no content checksum \(md5Checksum\) for b\.md/);
    assert.ok(!drive.downloads().includes(tree.idOf('b.md')));
    await readPage(session, handle, items.find((i) => i.nativeId === 'a'), op);
    const img = await session.readMedia({ scanId: handle.scanId, nativeId: 'a', handle: 'x.png' }, op);
    assert.equal(img.kind, 'error');
    assert.equal(img.diagnostic.code, 'SOURCE_UNSUPPORTED');
    assert.ok(!drive.downloads().includes(tree.idOf('x.png')));
  });

  test('a malformed md5Checksum is treated as missing', async () => {
    const tree = new DriveTree({ 'a.md': page('a', 'A') });
    tree.files[tree.idOf('a.md')].md5 = 'not-an-md5';
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const r = await readPage(session, handle, items[0], op, 'file-a-md-0a1b2c3d4e');
    assert.equal(r.diagnostic.code, 'SOURCE_UNSUPPORTED');
  });

  test('the checksum decides, never the size: bytes that match the listed checksum are read whatever size Drive lists', async () => {
    const tree = new DriveTree({ 'a.md': page('a', 'A') });
    const id = tree.idOf('a.md');
    tree.files[id].size = tree.files[id].bytes.byteLength + 1;
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const r = await readPage(session, handle, items[0], op);
    assert.equal(r.kind, 'ready');
    assert.equal(Buffer.from(r.markdown).toString('utf8'), page('a', 'A'));
  });
});

describe('review round 2', () => {
  // A PEM line rebuilt by the Markdown renderer from numeric, hex and named references and escapes.
  const disguise = (line, how) => {
    const [first, ...rest] = line;
    if (how === 'numeric') return `&#${first.charCodeAt(0)};${rest.join('')}`;
    if (how === 'hex') return `&#x${first.charCodeAt(0).toString(16)};${rest.join('')}`;
    if (how === 'named') return line.replace(/\+/g, '&plus;').replace(/\//g, '&sol;').replace(/=/g, '&equals;');
    if (how === 'mixed') return [...line].map((c, i) => (i % 3 === 0 ? `&#${c.charCodeAt(0)};` : i % 3 === 1 ? `&#X${c.charCodeAt(0).toString(16).toUpperCase()};` : /[+/=]/.test(c) ? `\\${c}` : c)).join('');
    if (how === 'markup') return `**${line.slice(0, 10)}**<!-- -->${line.slice(10, 30)}<span></span>${line.slice(30)}`;
    if (how === 'nested') return `&amp;#${first.charCodeAt(0)};${rest.join('')}`;
    throw new Error(how);
  };
  for (const how of ['numeric', 'hex', 'named', 'mixed', 'markup', 'nested']) {
    test(`a key disguised with ${how} character references or markup is SOURCE_INVALID_OUTPUT`, async () => {
      const sa = makeServiceAccount();
      const lines = pemLines(sa);
      const named = lines.find((l) => /[+/=]/.test(l)) ?? lines[0];
      const body = how === 'named' ? disguise(named, how) : lines.map((l) => disguise(l, how)).join('\n');
      const tree = new DriveTree({ 'k.md': page('k', 'K', `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`), 'ok.md': page('ok', 'OK', 'Plain &amp; simple, 100% fine: &lt;b&gt;') });
      const { session, drive } = await openSession({ tree, sa });
      const { op, logs } = makeOp(drive.fetch);
      const { handle, items } = await scanAll(session, op);
      const k = await readPage(session, handle, items.find((i) => i.nativeId === 'k'), op);
      assert.equal(k.kind, 'error');
      assert.equal(k.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
      const fine = await readPage(session, handle, items.find((i) => i.nativeId === 'ok'), op);
      assert.equal(fine.kind, 'ready', 'ordinary references are not secrets');
      assertNoSecret(sa, exposed(k, logs));
    });
  }

  test('a file name built from an escaped or entity-encoded key line is never printed (neutral warning)', async () => {
    const sa = makeServiceAccount();
    const line = pemLines(sa).find((l) => /[+/]/.test(l)) ?? pemLines(sa)[0];
    const tree = new DriveTree({ 'fine.md': page('fine', 'Fine') });
    // Unsafe (contains "\"), escaped, entity-encoded and plain names; a Markdown file and an image.
    // Drive names may contain "/" (one name, not a path): set them directly.
    const named = (name, content) => {
      tree.files[tree.add('placeholder', content)].name = name;
    };
    named(`${line.replace(/([+/])/g, '\\$1')}.md`, page('esc', 'Esc'));
    named(`${line.replace(/\//g, '&sol;').replace(/\+/g, '&#43;')}.png`, PNG);
    named(`${line.replace(/\//g, '%2F').replace(/\+/g, '%2B')}.txt`, 'x');
    const { session, drive, sessionLogs } = await openSession({ tree, sa });
    const { op, logs } = makeOp(drive.fetch);
    const { items } = await scanAll(session, op);
    assert.deepEqual(items.map((i) => i.nativeId), ['fine']);
    assert.equal(logs.filter((l) => /its name contains a credential value of this source/.test(l)).length, 3, logs.join('\n'));
    const text = exposed(items, logs, sessionLogs);
    assertNoSecret(sa, text);
    for (const fragment of [line.slice(0, 24), line.slice(-24)]) assert.ok(!text.includes(fragment.replace(/([+/])/g, '\\$1')) && !text.includes(fragment), 'no reversible fragment');
  });

  test('a listed size within the limit but a larger body is SOURCE_CHANGED (retryable), not a size-limit error; same for images', async () => {
    const big = 'x'.repeat(500);
    const page1 = new DriveTree({ 'a.md': page('a', 'A') });
    const id = page1.idOf('a.md');
    page1.files[id] = { ...page1.files[id], bytes: Buffer.from(page('a', 'A', big)), size: 64, lieLength: true };
    const s1 = await openSession({ tree: page1 });
    const small = { limits: { maxItems: 10, maxPageBytes: 100, maxMediaBytes: 100, maxRequests: 100 } };
    const changedPage = async () => {
      const op1 = makeOp(s1.drive.fetch, small).op;
      const scanned = await scanAll(s1.session, op1);
      const r = await readPage(s1.session, scanned.handle, scanned.items[0], op1);
      assert.equal(r.diagnostic.code, 'SOURCE_CHANGED');
      assert.equal(r.retryable, true);
    };
    await changedPage();
    // With a Content-Length that differs from the listing, too.
    page1.files[id].lieLength = false;
    await changedPage();

    const tree = new DriveTree({ 'a.md': page('a', 'A', '![x](x.png)'), 'x.png': Buffer.alloc(500, 1) });
    const xid = tree.idOf('x.png');
    tree.files[xid] = { ...tree.files[xid], size: 64, lieLength: true };
    const s2 = await openSession({ tree });
    const { op } = makeOp(s2.drive.fetch, { limits: { maxItems: 10, maxPageBytes: 1 << 20, maxMediaBytes: 100, maxRequests: 100 } });
    const { handle, items } = await scanAll(s2.session, op);
    await readPage(s2.session, handle, items[0], op);
    const r = await s2.session.readMedia({ scanId: handle.scanId, nativeId: 'a', handle: 'x.png' }, op);
    assert.equal(r.kind, 'error');
    assert.equal(r.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(r.retryable, true);
  });
});

describe('review round 3: what a reader gets back, and one function for every shown name', () => {
  const decodeRefs = (text) => text.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)));
  /** No secret in `text`, also after decoding character references and removing whitespace. */
  function assertClean(sa, text) {
    assertNoSecret(sa, text);
    const flat = decodeRefs(text).replace(/\\(.)/g, '$1').replace(/\s+/g, '');
    for (const secret of [sa.key.private_key_id, ...pemLines(sa)]) assert.ok(!flat.includes(secret), 'a reversible secret form leaked');
  }

  const splits = {
    'link (URL dropped when rendered)': (l) => `[${l.slice(0, 20)}](https://example.com)${l.slice(20)}`,
    'emphasis': (l) => `*${l.slice(0, 10)}*__${l.slice(10, 30)}__${l.slice(30)}`,
    'backslash hard break': (l) => `${l.slice(0, 25)}\\\n${l.slice(25)}`,
    'two-space hard break': (l) => `${l.slice(0, 25)}  \n${l.slice(25)}`,
    'inline code and a link title': (l) => `\`${l.slice(0, 15)}\`[${l.slice(15, 40)}](https://example.com "t")${l.slice(40)}`,
    // blocks-v2 rendering (engine PR A): an anchor is removed, an image title becomes a figure caption.
    'a heading anchor': (l) => `## ${l.slice(0, 25)} {#anchor}\n\n${l.slice(25)}`,
    // (a body image's title is not rendered: only an image field in a block shows it, as the caption)
    'an image caption': (l) => `${l.slice(0, 25)}\n\n:::photo\n\n![](images/x.png "${l.slice(25)}")\n\n:::`,
    'an anchor, then a body image with an unrelated title': (l) => `## ${l.slice(0, 25)} {#anchor}\n\n![](images/x.png "unrelated")\n\n${l.slice(25)}`,
    'prose before a block marker and the block image caption': (l) => `${l.slice(0, 25)}\n\n:::photo\n\n![](images/x.png "${l.slice(25)}")\n\n:::`,
    'a block text and its image caption, the image with alt': (l) => `:::photo\n\n${l.slice(0, 25)}\n\n![road](images/x.png "${l.slice(25)}")\n\n:::`,
    'a body image title, then a block caption': (l) => `${l.slice(0, 25)}\n\n![](images/x.png "unrelated")\n\n:::photo\n\n![road](images/x.png "${l.slice(25)}")\n\n:::`,
    'a block caption, then a body image title': (l) => `:::photo\n\n![road](images/x.png "${l.slice(0, 25)}")\n\n:::\n\n![](images/x.png "unrelated")\n\n${l.slice(25)}`,
    'two answers with task markers and IDs': (l) => `:::question\n\n- [x] ${l.slice(0, 25)} {#one}\n- [ ] ${l.slice(25)} {#two}\n\n:::`,
    'a block marker with a formatted argument': (l) => `${l.slice(0, 25)}\n\n:::photo *preset*\n\n![](images/x.png "${l.slice(25)}")\n\n:::`,
    // A component fence renders its values (no keys), in its schema's order: the scan reads every
    // fragment in any order (assembledFrom), so no rendering order escapes it.
    'a component field, then a block caption': (l) => `\`\`\`component\nname: hero\ntitle: "${l.slice(0, 25)}"\n\`\`\`\n\n:::photo\n\n![road](images/x.png "${l.slice(25)}")\n\n:::`,
    'a block caption, then a component field': (l) => `:::photo\n\n![road](images/x.png "${l.slice(0, 25)}")\n\n:::\n\n\`\`\`component\ntitle: "${l.slice(25)}"\nname: hero\n\`\`\``,
    'two component fields in another order than rendered': (l) => `\`\`\`component\ntext: "${l.slice(25)}"\nname: hero\ntitle: "${l.slice(0, 25)}"\n\`\`\``,
    'two adjacent component fences, fields reordered': (l) => `\`\`\`component\ntitle: "${l.slice(0, 25)}"\nname: hero\n\`\`\`\n\n\`\`\`component\nname: hero\ntitle: "${l.slice(25)}"\n\`\`\``,
    'three component fields, reordered': (l) => `\`\`\`component\ntext: "${l.slice(40)}"\nname: hero\ntitle: "${l.slice(0, 20)}"\nsubtitle: "${l.slice(20, 40)}"\n\`\`\``,
    'a plain component field, then a Markdown field (link text)': (l) => `\`\`\`component\nname: lesson\nlessonId: example\nsteps:\n  - id: step\n    title: "${l.slice(0, 25)}"\n    body: "[${l.slice(25)}](https://example.com)"\n\`\`\``,
    'a Markdown component field, then a block caption': (l) => `\`\`\`component\nname: hero\ntext: "*${l.slice(0, 25)}*"\n\`\`\`\n\n:::photo\n\n![road](images/x.png "${l.slice(25)}")\n\n:::`,
    'a plain component field, then a list-only Markdown field': (l) => `\`\`\`component\nname: lesson\nlessonId: example\nsteps:\n  - id: step\n    title: "${l.slice(0, 25)}"\n    body: "- ${l.slice(25)}"\n\`\`\``,
    'a block caption, then prose far below, in reverse order': (l) => `${l.slice(25)}\n\n## Раздел\n\nТекст.\n\n:::photo\n\n![road](images/x.png "${l.slice(0, 25)}")\n\n:::`,
  };
  for (const [name, split] of Object.entries(splits)) {
    test(`a key line split by ${name} is SOURCE_INVALID_OUTPUT; the key ID split by a link too`, async () => {
      const sa = makeServiceAccount();
      const kid = sa.key.private_key_id;
      const tree = new DriveTree({
        'pem.md': page('pem', 'PEM', pemLines(sa).map((l) => split(l)).join('\n\n')),
        'images/x.png': PNG,
        'kid.md': page('kid', 'Kid', `[${kid.slice(0, 12)}](https://example.com/x)${kid.slice(12)}`),
        'ok.md': page('ok', 'OK', '[Docs](https://example.com) and *emphasis*, `code`, a  \nbreak.'),
      });
      const { session, drive } = await openSession({ tree, sa });
      const { op, logs } = makeOp(drive.fetch);
      const { handle, items } = await scanAll(session, op);
      for (const id of ['pem', 'kid']) {
        const r = await readPage(session, handle, items.find((i) => i.nativeId === id), op);
        assert.equal(r.kind, 'error', id);
        assert.equal(r.diagnostic.code, 'SOURCE_INVALID_OUTPUT', id);
      }
      assert.equal((await readPage(session, handle, items.find((i) => i.nativeId === 'ok'), op)).kind, 'ready');
      assertClean(sa, exposed(logs));
    });
  }

  test('every error and warning path with a secret-bearing (entity-encoded) name shows a neutral placeholder', async () => {
    const sa = makeServiceAccount();
    const kid = sa.key.private_key_id;
    const encoded = `&#${kid.charCodeAt(0)};${kid.slice(1)}`;
    const seen = [];
    const run = async (build, settings) => {
      const tree = new DriveTree({ 'fine.md': page('fine', 'Fine', '![x](images/x.png)') });
      build(tree);
      const { session, drive, sessionLogs } = await openSession({ tree, sa, ...(settings ? { settings } : {}) });
      const { op, logs } = makeOp(drive.fetch);
      let outcome;
      try {
        const { handle, items } = await scanAll(session, op);
        const pages = [];
        for (const item of items) pages.push(await session.readPage({ scanId: handle.scanId, nativeId: item.nativeId, pageId: item.nativeId.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'p', expectedRevision: item.revision }, op));
        const media = await session.readMedia({ scanId: handle.scanId, nativeId: 'fine', handle: 'images/x.png' }, op);
        outcome = { items, pages, media };
      } catch (error) {
        outcome = { code: error.code, message: error.message, fix: error.fix };
      }
      const check = await session.checkConnection(makeOp(drive.fetch).op);
      seen.push(outcome);
      try {
        assertClean(sa, exposed(outcome, check, logs, sessionLogs));
      } catch (error) {
        throw new Error(`case ${seen.length}: ${error.message}; ${exposed(outcome, check, logs).replaceAll(sa.key.private_key_id, '<KID>').replace(/[0-9a-f]{39}/g, '<KID39>')}`);
      }
      assert.ok(!exposed(outcome, check, logs, sessionLogs).includes(encoded), 'the encoded name is never shown');
      return { outcome, text: exposed(outcome, logs) };
    };
    const named = (tree, p, content, name) => {
      tree.files[tree.add(p, content)].name = name;
    };
    // Duplicate secret-bearing Markdown files: the SOURCE_UNSUPPORTED error names them by placeholder.
    const dup = await run((t) => {
      named(t, 'a.md', page('a', 'A'), `${encoded}.md`);
      named(t, 'b.md', page('b', 'B'), `${encoded}.md`);
    });
    assert.equal(dup.outcome.code, 'SOURCE_UNSUPPORTED');
    assert.match(dup.outcome.message, /same name in one folder: a file whose name contains credential material \(Drive file \w+\)/);
    // Duplicate secret-bearing folders, an unsupported type, a shortcut, a Google Doc, an unsafe name, an image.
    await run((t) => {
      named(t, 'd1/x.md', page('x1', 'X1'), 'placeholder');
      t.files[t.idOf('d1')].name = encoded;
      named(t, 'd2/y.md', page('y1', 'Y1'), 'placeholder2');
      t.files[t.idOf('d2')].name = encoded;
    });
    for (const [file, content] of [[`${encoded}.txt`, 'x'], [`${encoded}.md`, { mimeType: 'application/vnd.google-apps.shortcut' }], [encoded, { mimeType: 'application/vnd.google-apps.document' }], [`a\\${encoded}.md`, page('u', 'U')], [`${encoded}.png`, PNG], [`${encoded}.md`, page('m', 'M')]]) {
      await run((t) => named(t, 'tmp', content, file));
    }
    // Images: a secret-bearing folder on the path, a missing checksum, and a too-deep chain ending in a secret name.
    await run((t) => {
      t.add('images/x.png', PNG);
      t.files[t.idOf('images/x.png')].md5 = null;
      named(t, 'images/y.png', PNG, `${encoded}.png`);
    });
    await run((t) => {
      let p = 'deep';
      for (let i = 0; i < 31; i += 1) p += `/d${i}`;
      named(t, `${p}/z.md`, page('z', 'Z'), 'z.md');
      t.files[t.idOf(`${p}`)].name = encoded;
    });
    // The subfolder setting itself is part of the binding: refused when the session is created.
    await assert.rejects(openSession({ tree: new DriveTree(), sa, settings: settingsFor({ subfolder: encoded }) }), (error) => {
      assert.equal(error.code, 'SOURCE_CONFIG_INVALID');
      assertClean(sa, `${error.message} ${error.fix}`);
      assert.ok(!error.message.includes(encoded));
      return true;
    });
    assert.ok(seen.length >= 10);
  });
});

describe('review round 4: decoded YAML, the short final PEM line, Drive metadata in messages', () => {
  const hexEscape = (text) => [...text].map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  const uEscape = (text) => [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  const withFrontMatter = (id, extra, body = 'Text.') => `---\nid: ${id}\npath: /lessons/${id}\n${extra}\n---\n\n# Title\n\n${body}\n`;

  test('secrets written as YAML escapes in front matter or a component fence (any case) are SOURCE_INVALID_OUTPUT; ordinary escapes stay ready', async () => {
    const sa = makeServiceAccount();
    const line = pemLines(sa)[0];
    const body = pemLines(sa).join('');
    const tree = new DriveTree({
      'fm-hex.md': withFrontMatter('fm-hex', `title: "${hexEscape(sa.key.private_key_id)}"`),
      'fm-u.md': withFrontMatter('fm-u', `description: "${uEscape(line)}"`),
      'fm-body.md': withFrontMatter('fm-body', `title: "${hexEscape(body)}"`),
      'fm-json.md': withFrontMatter('fm-json', `title: "${hexEscape(sa.json)}"`),
      'hero.md': withFrontMatter('hero', 'title: Hero', `\`\`\`component\nname: hero\ntitle: "${hexEscape(line)}"\n\`\`\``),
      'hero-case.md': withFrontMatter('hero-case', 'title: Hero', `\`\`\`Component\nname: hero\ntitle: "${uEscape(sa.key.private_key_id)}"\n\`\`\``),
      'key.md': withFrontMatter('key', 'title: Key', `\`\`\`component\nname: hero\n"${hexEscape(sa.key.private_key_id)}": x\n\`\`\``),
      'md-field.md': withFrontMatter('md-field', 'title: Field', `\`\`\`component\nname: hero\ntext: "[${hexEscape(line.slice(0, 20))}](https://example.com)${hexEscape(line.slice(20))}"\n\`\`\``),
      'ok.md': withFrontMatter('ok', 'title: "Caf\\u00e9 \\x41BC"', '```component\nname: hero\ntitle: "Hello \\u0041"\n```'),
    });
    const { session, drive } = await openSession({ tree, sa });
    const { op, logs } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    for (const item of items) {
      const r = await readPage(session, handle, item, op);
      if (item.nativeId === 'ok') assert.equal(r.kind, 'ready');
      else {
        assert.equal(r.kind, 'error', item.nativeId);
        assert.equal(r.diagnostic.code, 'SOURCE_INVALID_OUTPUT', item.nativeId);
      }
    }
    assert.equal(items.length, 9);
    assertNoSecret(sa, exposed(logs));
  });

  test('the short final PEM body line is registered and refused in a page', async () => {
    const sa = makeServiceAccount();
    const body = sa.key.private_key.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
    const last = body[body.length - 1];
    assert.ok(last.length < 40 && last.length >= 16, `a short final line (${last.length})`);
    const tree = new DriveTree({ 'last.md': page('last', 'Last', `\`${last}\``), 'ok.md': page('ok', 'OK') });
    const { session, drive, registered } = await openSession({ tree, sa });
    assert.ok(registered.has(last), 'registered with the engine');
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const r = await readPage(session, handle, items.find((i) => i.nativeId === 'last'), op);
    assert.equal(r.diagnostic?.code, 'SOURCE_INVALID_OUTPUT');
    assert.equal((await readPage(session, handle, items.find((i) => i.nativeId === 'ok'), op)).kind, 'ready');
  });

  test('a MIME type that is secret-bearing or implausible never reaches a warning', async () => {
    const sa = makeServiceAccount();
    const kid = sa.key.private_key_id;
    const tree = new DriveTree({ 'ok.md': page('ok', 'OK') });
    tree.add('a', { mimeType: `application/vnd.google-apps.&#${kid.charCodeAt(0)};${kid.slice(1)}` });
    tree.add('b', { mimeType: `application/vnd.google-apps.${kid}` });
    tree.add('c', { mimeType: 'application/vnd.google-apps.x y<script>' });
    tree.add('d', { mimeType: 'application/vnd.google-apps.spreadsheet' });
    const { session, drive, sessionLogs } = await openSession({ tree, sa });
    const { op, logs } = makeOp(drive.fetch);
    await scanAll(session, op);
    const text = exposed(logs, sessionLogs);
    assertNoSecret(sa, text);
    assert.ok(!text.includes(`&#${kid.charCodeAt(0)};${kid.slice(1)}`));
    assert.doesNotMatch(text, /<script>/);
    assert.equal(logs.filter((l) => /Google-native file \(an unrecognised value\)/.test(l)).length, 3, logs.join('\n'));
    assert.ok(logs.some((l) => /Google-native file \(spreadsheet\)/.test(l)));
  });
});
