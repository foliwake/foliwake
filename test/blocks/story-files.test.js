// The output folder of `foliwake blocks render` is owned by the command as a
// whole (src/blocks/story-files.ts, reviews of #120): a run builds a fresh folder
// and swaps it in; nothing outside the folder is ever written or removed; a
// folder without the command's marker, a malformed manifest or a link on the
// folder's path is refused with nothing changed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { renderStories } from '../../dist/blocks/stories.js';
import { MARKER } from '../../dist/blocks/story-files.js';
import { starterSite } from './helpers.js';

const cleanups = [];
after(() => Promise.all(cleanups.map((fn) => fn())));
async function site() {
  const s = await starterSite();
  cleanups.push(s.remove);
  return s;
}
const OUT = '.foliwake/stories';
const read = (file) => readFileSync(file, 'utf8');
async function tree(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.map((e) => `${path.relative(dir, path.join(e.parentPath, e.name))}${e.isSymbolicLink() ? '@' : ''}`).sort();
}

test('an invalid id such as {#../../victim} and a repeated id are reported and never written', async () => {
  const s = await site();
  await s.write('.foliwake/victim.html', 'mine');
  await s.write('components/note/note.example.md', '<!-- example: Escape {#../../victim} -->\n\n:::note\n\nA.\n\n:::\n\n<!-- example: One {#same} -->\n\n:::note\n\nB.\n\n:::\n\n<!-- example: Two {#same} -->\n\n:::note\n\nC.\n\n:::\n');
  const { manifest, diagnostics } = await renderStories({ codeRoot: s.cwd, outDir: path.join(s.cwd, OUT) });
  assert.deepEqual(diagnostics.map((d) => [d.code, d.line]), [['EXAMPLE_ID_INVALID', 1], ['EXAMPLE_ID_DUPLICATE', 17]]);
  assert.deepEqual(manifest.blocks[0].cases.map((c) => c.id), ['same']);
  assert.equal(read(path.join(s.cwd, '.foliwake/victim.html')), 'mine');
  assert.ok(!existsSync(path.join(s.cwd, '.foliwake/victim.json')));
  assert.match(read(path.join(s.cwd, OUT, 'note/same.html')), /B\./, 'the first of the repeated ids, not overwritten by the second');
});

test('each run replaces the whole folder: stale outputs and anything put inside go, nothing outside changes, no temporary folder stays', async () => {
  const s = await site();
  const out = path.join(s.cwd, OUT);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  assert.match(read(path.join(out, MARKER)), /Foliwake owns this folder; do not put your own files in it\./);
  await s.write('.foliwake/neighbour.txt', 'keep');
  await writeFile(path.join(out, 'note/mine.html'), 'inside the owned folder');
  await s.write('components/note/note.example.md', '<!-- example: Only {#only} -->\n\n:::note\n\nX.\n\n:::\n');
  await renderStories({ codeRoot: s.cwd, outDir: out });
  assert.deepEqual((await tree(path.join(out, 'note'))), ['only.html', 'only.json']);
  assert.equal(read(path.join(s.cwd, '.foliwake/neighbour.txt')), 'keep');
  assert.deepEqual((await readdir(path.join(s.cwd, '.foliwake'))).sort(), ['neighbour.txt', 'stories']);
});

test('a forged manifest cannot reach outside the folder; links inside the old folder are removed, never followed', async () => {
  const s = await site();
  const out = path.join(s.cwd, OUT);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  const victim = path.join(s.cwd, 'victim');
  await mkdir(victim);
  await writeFile(path.join(victim, 'text-only.html'), 'keep');
  await writeFile(path.join(s.cwd, 'secret.txt'), 'keep');
  await rm(path.join(out, 'note'), { recursive: true });
  await symlink(victim, path.join(out, 'note'));
  await symlink(path.join(s.cwd, 'secret.txt'), path.join(out, 'quiz', 'linked.html'));
  const manifest = JSON.parse(read(path.join(out, 'manifest.json')));
  await writeFile(path.join(out, 'manifest.json'), JSON.stringify({ ...manifest, files: [...manifest.files, 'note/text-only.html'], digests: { ...manifest.digests, 'note/text-only.html': 'a'.repeat(64) } }));
  await renderStories({ codeRoot: s.cwd, outDir: out });
  assert.deepEqual(await readdir(victim), ['text-only.html']);
  assert.equal(read(path.join(victim, 'text-only.html')), 'keep');
  assert.equal(read(path.join(s.cwd, 'secret.txt')), 'keep');
  assert.ok(!(await tree(out)).some((entry) => entry.endsWith('@')), 'the new folder has no links');
});

test('refused with nothing changed: no marker, a malformed manifest (null or invalid digest, foreign path), a linked folder or parent', async () => {
  const s = await site();
  const out = path.join(s.cwd, OUT);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  const before = await tree(out);
  const manifestFile = path.join(out, 'manifest.json');
  const manifest = JSON.parse(read(manifestFile));
  const cases = [
    [{ ...manifest, digests: { ...manifest.digests, 'note/titled.html': null } }, /no valid sha-256 for note\/titled\.html/],
    [{ ...manifest, digests: { ...manifest.digests, 'note/titled.html': 'not-a-digest' } }, /no valid sha-256 for note\/titled\.html/],
    [{ ...manifest, files: [...manifest.files, '../../secret.txt'] }, /lists "\.\.\/\.\.\/secret\.txt"/],
    [{ ...manifest, digests: null }, /not empty and was not written by `foliwake blocks render`/],
  ];
  for (const [forged, message] of cases) {
    await writeFile(manifestFile, JSON.stringify(forged));
    await assert.rejects(renderStories({ codeRoot: s.cwd, outDir: out }), message);
    assert.deepEqual(await tree(out), before);
  }
  await writeFile(manifestFile, JSON.stringify(manifest));
  await rm(path.join(out, MARKER));
  await assert.rejects(renderStories({ codeRoot: s.cwd, outDir: out }), /no \.foliwake-blocks-render/);
  assert.ok(existsSync(path.join(out, 'quiz/explained.html')));

  const real = path.join(s.cwd, 'real-stories');
  await mkdir(real);
  await writeFile(path.join(real, 'mine.txt'), 'keep');
  await symlink(real, path.join(s.cwd, 'linked'));
  await assert.rejects(renderStories({ codeRoot: s.cwd, outDir: path.join(s.cwd, 'linked') }), /linked is not a folder \(a link or a file\)/);
  await assert.rejects(renderStories({ codeRoot: s.cwd, outDir: path.join(s.cwd, 'linked', 'stories') }), /linked is not a folder \(a link or a file\)/);
  assert.deepEqual(await readdir(real), ['mine.txt']);
  assert.ok(!(await readdir(s.cwd)).some((name) => /\.(new|old)-[0-9a-f]+$/.test(name)), 'no temporary folder left behind');
});

test('a run stopped between its renames is finished by the next one: the set-aside output comes back, leftovers go', async () => {
  const { rename } = await import('node:fs/promises');
  const s = await site();
  const out = path.join(s.cwd, OUT);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  const parent = path.dirname(out);
  // Stopped after "old folder aside", before "new folder in place".
  await rename(out, path.join(parent, '.stories.old-0123456789ab'));
  await mkdir(path.join(parent, '.stories.new-0123456789ab'));
  await writeFile(path.join(parent, '.stories.new-0123456789ab', MARKER), 'x');
  await mkdir(path.join(parent, '.stories.new-notours'));
  await writeFile(path.join(parent, '.stories.new-notours', 'keep.txt'), 'keep');
  await s.write('components/note/note.example.md', '<!-- example: Again {#again} -->\n\n:::note\n\nY.\n\n:::\n');
  await renderStories({ codeRoot: s.cwd, outDir: out });
  assert.deepEqual(await tree(path.join(out, 'note')), ['again.html', 'again.json']);
  assert.deepEqual((await readdir(parent)).sort(), ['.stories.new-notours', 'stories'], 'only what is not the command\'s stays');
});

test('the target and its parents are checked by path segments, inside and outside the code folder', async () => {
  const s = await site();
  const elsewhere = path.join(s.cwd, 'elsewhere');
  await mkdir(elsewhere);
  await symlink(elsewhere, path.join(s.cwd, '..cache'));
  await assert.rejects(renderStories({ codeRoot: s.cwd, outDir: path.join(s.cwd, '..cache', 'stories') }), /\.\.cache is not a folder \(a link or a file\)/);
  const outside = path.join(s.cwd, 'outside-link');
  await symlink(elsewhere, outside);
  const site2 = await site();
  await assert.rejects(renderStories({ codeRoot: site2.cwd, outDir: path.join(outside, 'stories') }), /outside-link is not a folder \(a link or a file\)/);
  await assert.rejects(renderStories({ codeRoot: site2.cwd, outDir: path.dirname(site2.cwd) }), /contains the code folder/);
  await assert.rejects(renderStories({ codeRoot: site2.cwd, outDir: site2.cwd }), /contains the code folder/);
  assert.deepEqual(await readdir(elsewhere), []);
  const fine = await renderStories({ codeRoot: site2.cwd, outDir: path.join(s.cwd, 'plain', 'stories') });
  assert.equal(fine.manifest.blocks.length, 3, 'an ordinary folder outside the code folder works');
});

test('two runs at once: one holds the folder lock, the other is refused; nothing is left behind', async () => {
  const s = await site();
  const out = path.join(s.cwd, OUT);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  const results = await Promise.allSettled([renderStories({ codeRoot: s.cwd, outDir: out }), renderStories({ codeRoot: s.cwd, outDir: out })]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /another `foliwake blocks render` \(pid .* on .*\) is writing/);
  assert.equal(JSON.parse(read(path.join(out, 'manifest.json'))).blocks.length, 3);
  assert.deepEqual((await readdir(path.dirname(out))).sort(), ['stories'], 'no temporary folder and no lock left');
});

test('two CLI processes at once never break the output; a lock of a process that is gone is taken over', async () => {
  const { spawn } = await import('node:child_process');
  const s = await site();
  const out = path.join(s.cwd, OUT);
  const cli = path.resolve(import.meta.dirname, '../../src/cli/foliwake.js');
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, 'blocks', 'render'], { cwd: s.cwd, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.once('exit', (code) => resolve({ code, stderr }));
  });
  const runs = await Promise.all([run(), run(), run()]);
  assert.ok(runs.some((r) => r.code === 0), JSON.stringify(runs));
  for (const r of runs) assert.ok(r.code === 0 || /is writing/.test(r.stderr), r.stderr);
  assert.equal(JSON.parse(read(path.join(out, 'manifest.json'))).blocks.length, 3);
  assert.deepEqual((await readdir(path.dirname(out))).sort(), ['stories']);

  await writeFile(path.join(path.dirname(out), '.stories.lock'), `999999999\n${(await import('node:os')).hostname()}\n`);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  assert.deepEqual((await readdir(path.dirname(out))).sort(), ['stories'], 'the abandoned lock was taken over and released');
  await writeFile(path.join(path.dirname(out), '.stories.lock'), `${process.pid}\nanother-host\n`);
  await assert.rejects(renderStories({ codeRoot: s.cwd, outDir: out }), /is writing/, 'a lock of another host is never taken over');
});

test('if the new folder cannot be put in place, the previous output comes back (rollback)', async () => {
  const { claimOutput, replaceOutput } = await import('../../dist/blocks/story-files.js');
  const s = await site();
  const out = path.join(s.cwd, OUT);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  const before = await tree(out);
  await claimOutput(s.cwd, out);
  await assert.rejects(
    replaceOutput(s.cwd, out, new Map([['manifest.json', '{}']]), { beforeInstall: (fresh) => rm(fresh, { recursive: true }) }),
    /ENOENT/,
  );
  assert.deepEqual(await tree(out), before);
  assert.deepEqual((await readdir(path.dirname(out))).sort(), ['stories']);
});

test('two runs that find the same abandoned lock: only one takes it over, the other is refused', async () => {
  const s = await site();
  const out = path.join(s.cwd, OUT);
  await renderStories({ codeRoot: s.cwd, outDir: out });
  const lock = path.join(path.dirname(out), '.stories.lock');
  for (let round = 0; round < 5; round += 1) {
    await writeFile(lock, `999999999\n${(await import('node:os')).hostname()}\n`);
    const results = await Promise.allSettled([renderStories({ codeRoot: s.cwd, outDir: out }), renderStories({ codeRoot: s.cwd, outDir: out })]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'], JSON.stringify(results.map((r) => r.reason?.message)));
    assert.match(results.find((r) => r.status === 'rejected').reason.message, /is writing|is taking over|could not take the lock/);
    assert.equal(JSON.parse(read(path.join(out, 'manifest.json'))).blocks.length, 3);
    assert.deepEqual((await readdir(path.dirname(out))).sort(), ['stories'], 'no lock, guard or temporary folder left');
  }
});

test('a takeover never removes a live lock that replaced the abandoned one after it was read', async () => {
  const os = await import('node:os');
  const { lockOutput, lockFileOf } = await import('../../dist/blocks/output-lock.js');
  const s = await site();
  const target = path.join(s.cwd, 'locked-out');
  const lock = lockFileOf(target);
  await writeFile(lock, `999999999\n${os.hostname()}\n`);
  const live = `${process.pid}\n${os.hostname()}\n`;
  await assert.rejects(lockOutput(target, { beforeTakeOver: () => writeFile(lock, live) }), /is writing/);
  assert.equal(read(lock), live, 'the other run keeps its lock');
  await rm(lock);
});

test('a takeover never removes a new lock of a reused pid (same pid and host, another acquisition)', async () => {
  const { lockOutput, lockFileOf } = await import('../../dist/blocks/output-lock.js');
  const s = await site();
  const target = path.join(s.cwd, 'reused-pid');
  const lock = lockFileOf(target);
  await lockOutput(target); // its owner "dies" without releasing: an abandoned lock of this pid
  let checks = 0;
  let releaseNew;
  let newLock;
  const attempt = lockOutput(target, {
    alive: () => (checks += 1) > 1, // dead when first read; the pid then runs again (reused)
    beforeTakeOver: async () => {
      if (releaseNew) return;
      await rm(lock); // another run takes the abandoned lock over…
      releaseNew = await lockOutput(target); // …and a new run with the same pid and host holds it
      newLock = read(lock);
    },
  });
  await assert.rejects(attempt, /is writing/);
  assert.equal(read(lock), newLock, 'the new run keeps its lock');
  await releaseNew();
  assert.equal(existsSync(lock), false);
});
