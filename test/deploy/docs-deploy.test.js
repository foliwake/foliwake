// Documentation publishing (docs.foliwake.org):
//   deploy/docs/docs-deploy.py   the SSH forced command of the docs deploy key
//   .github/workflows/docs.yml   its `publish` job (inert until enabled)
// The forced command runs against temporary directories (FOLIWAKE_DOCS_ROOT,
// FOLIWAKE_DOCS_STATE). Archives are made by a small Python helper, so the
// hostile ones (symlinks, devices, traversal) are exactly what tarfile writes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, describe, test } from 'node:test';
import YAML from 'yaml';
import { deployScript } from './deploy-scripts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOCS = deployScript(ROOT, 'deploy/docs/docs-deploy.py');
const SCRIPT = DOCS.file;
const NO_PYTHON = spawnSync('python3', ['--version']).status !== 0 && 'python3 is not available';

// Writes a tar.gz to stdout from a JSON list of entries on stdin:
// {name, type: file|dir|symlink|link|chr|fifo, data?, zeros?, target?}; {"trailer": "..."} appends raw bytes.
const MAKE_TAR = `
import gzip, io, json, sys, tarfile
spec = json.load(sys.stdin)
raw = io.BytesIO()
with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as tar:
    for e in spec['entries']:
        info = tarfile.TarInfo(e['name'])
        kind = e.get('type', 'file')
        data = None
        if kind == 'file':
            data = (b'\\0' * e['zeros']) if 'zeros' in e else e.get('data', '').encode()
            info.size = len(data)
            info.mode = e.get('mode', 0o644)
        elif kind == 'dir':
            info.type, info.mode = tarfile.DIRTYPE, 0o755
        elif kind == 'symlink':
            info.type, info.linkname = tarfile.SYMTYPE, e['target']
        elif kind == 'link':
            info.type, info.linkname = tarfile.LNKTYPE, e['target']
        elif kind == 'chr':
            info.type, info.devmajor, info.devminor = tarfile.CHRTYPE, 1, 3
        elif kind == 'fifo':
            info.type = tarfile.FIFOTYPE
        elif kind == 'sparse10':
            # PAX 1.0 sparse: a 1-GiB file from a few bytes (the map is in the data).
            info.pax_headers = {'GNU.sparse.major': '1', 'GNU.sparse.minor': '0', 'GNU.sparse.name': e['name'], 'GNU.sparse.realsize': str(1 << 30)}
            info.name = 'GNUSparseFile.0/' + e['name']
            data = b'1\\n0\\n1\\n'.ljust(512, b'\\0') + b'x'
            info.size = len(data)
        elif kind == 'sparse01':
            info.pax_headers = {'GNU.sparse.size': str(1 << 30), 'GNU.sparse.numblocks': '1', 'GNU.sparse.map': '0,1'}
            data = b'x'
            info.size = 1
        elif kind == 'gnusparse':
            info.type, info.size = tarfile.GNUTYPE_SPARSE, 0
        tar.addfile(info, io.BytesIO(data) if data is not None else None)
out = gzip.compress(raw.getvalue(), mtime=0) + spec.get('trailer', '').encode()
sys.stdout.buffer.write(out)
`;

let base;
let docs;
let state;
const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-docs-deploy-')));
after(() => rmSync(scratch, { recursive: true, force: true }));

function tarGz(entries, trailer = '') {
  const done = spawnSync('python3', ['-I', '-c', MAKE_TAR], { input: JSON.stringify({ entries, trailer }), maxBuffer: 64 * 1024 * 1024 });
  assert.equal(done.status, 0, String(done.stderr));
  return done.stdout;
}

const page = (version, title = version) => `<h1>${title}</h1><script src="/assets/app.${version}.js"></script>`;
const site = (version, extra = [], trailer = '') => tarGz([
  { name: '.', type: 'dir' },
  { name: './assets', type: 'dir' },
  { name: `./assets/app.${version}.js`, data: `console.log(${JSON.stringify(version)})` },
  { name: './assets/shared.css', data: 'body{}' },
  { name: './guide', type: 'dir' },
  { name: './guide/index.html', data: page(version, `guide ${version}`) },
  { name: './index.html', data: page(version) },
  ...extra,
], trailer);

const env = (extra = {}) => ({ PATH: process.env.PATH, FOLIWAKE_DOCS_ROOT: docs, FOLIWAKE_DOCS_STATE: state, ...extra });
const parse = (stdout, stderr) => {
  try {
    return JSON.parse(stdout);
  } catch {
    return { raw: String(stdout), stderr: String(stderr) };
  }
};

// Fault injection lives here, not in the script: the harness loads docs-deploy.py as a module, replaces
// its after_install() hook (crash or delay between two renames) and, with `trace`, records every fsync of
// a regular file (by inode), every directory fsync (by path) and every state.json write, in order, into a file. Production reads no test variables.
const HARNESS = `
import importlib.util, json, os, stat, sys, time
sys.dont_write_bytecode = True  # no __pycache__ beside the script
spec = importlib.util.spec_from_file_location('docs_deploy', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
faults = json.loads(sys.argv[2])
def after_install(installed):
    if faults.get('delayMs'):
        time.sleep(faults['delayMs'] / 1000)
    if faults.get('crashAfter') and installed >= faults['crashAfter']:
        os._exit(70)
module.after_install = after_install
if faults.get('trace'):
    events = []
    real_fsync, real_save, real_dir = os.fsync, module.save_state, module.fsync_dir
    def fsync(fd):
        info = os.fstat(fd)
        if stat.S_ISREG(info.st_mode):
            events.append(['fsync', info.st_ino])
        return real_fsync(fd)
    def fsync_dir(path):
        events.append(['dir', path])
        return real_dir(path)
    def save_state(state):
        events.append(['state', bool(state.get('swapping'))])
        return real_save(state)
    os.fsync, module.save_state, module.fsync_dir = fsync, save_state, fsync_dir
    try:
        module.main()
    finally:
        with open(faults['trace'], 'w') as out:
            json.dump(events, out)
else:
    module.main()
`;
const harnessArgs = (faults) => ['-I', '-c', HARNESS, SCRIPT, JSON.stringify(faults)];

/** Runs the script on `input`; with `faults`, through the test harness above. */
function run(input, extra = {}, faults = null) {
  const done = spawnSync('python3', faults ? harnessArgs(faults) : ['-I', SCRIPT], { input, env: env(extra), maxBuffer: 16 * 1024 * 1024 });
  return { status: done.status, output: parse(done.stdout, done.stderr) };
}

const request = (body) => Buffer.from(JSON.stringify(body));
const read = (...p) => readFileSync(path.join(docs, ...p), 'utf8');
const live = () => readdirSync(docs).sort();
const assets = () => readdirSync(path.join(docs, 'assets')).sort();
const savedState = () => JSON.parse(readFileSync(path.join(state, 'state.json'), 'utf8'));
const previousDir = () => path.join(state, savedState().previous.dir);
/** Temporary trees nothing refers to any more (rollback copies named in state.json are not leftovers). */
const leftovers = () => {
  let referenced = [];
  try {
    const s = savedState();
    referenced = [s.previous?.dir, s.swapping?.snapshot?.dir];
  } catch {}
  return readdirSync(state).filter((n) => /^(incoming|snapshot|trash|\.state)-/.test(n) && !referenced.includes(n));
};

beforeEach(() => {
  base = mkdtempSync(path.join(scratch, 'case-'));
  docs = path.join(base, 'docs');
  state = path.join(base, 'docs-state');
  mkdirSync(docs);
  mkdirSync(state);
  // The manually deployed site that is live before the first automated deploy.
  mkdirSync(path.join(docs, 'assets'));
  writeFileSync(path.join(docs, 'assets', 'old.js'), 'old');
  writeFileSync(path.join(docs, 'index.html'), '<h1>manual</h1>');
  writeFileSync(path.join(docs, 'stale.html'), 'stale');
});

describe('docs-deploy.py: deploy, replace and rollback', { skip: NO_PYTHON || DOCS.skip }, () => {
  test('deploy replaces the contents, keeps the directory itself (bind mount), records the revision', () => {
    const inode = statSync(docs).ino;
    const sha = 'a'.repeat(40);
    const res = run(site('v1'), { SSH_ORIGINAL_COMMAND: `docs-deploy ${sha}` });
    assert.equal(res.status, 0, JSON.stringify(res.output));
    assert.equal(res.output.result, 'done');
    assert.equal(res.output.revision, sha);
    assert.match(res.output.id, /^[0-9a-f]{64}$/);
    assert.equal(res.output.files, undefined, 'no file list in the answer');
    assert.equal(statSync(docs).ino, inode);
    assert.deepEqual(live(), ['assets', 'guide', 'index.html']);
    assert.equal(read('index.html'), page('v1'));
    // The assets of the version that was live before stay (old pages still load them).
    assert.deepEqual(assets(), ['app.v1.js', 'old.js', 'shared.css']);
    assert.equal(statSync(path.join(docs, 'index.html')).mode & 0o777, 0o644);
    assert.equal(statSync(path.join(docs, 'guide')).mode & 0o777, 0o755);
    // The manual version is the rollback copy, stale file included.
    assert.ok(existsSync(path.join(previousDir(), 'stale.html')));
    assert.deepEqual(leftovers(), []);
  });

  test('hashed assets: the previous version is kept, older ones are pruned', () => {
    run(site('v1'));
    run(site('v2'));
    assert.deepEqual(assets(), ['app.v1.js', 'app.v2.js', 'shared.css']);
    run(site('v3'));
    assert.deepEqual(assets(), ['app.v2.js', 'app.v3.js', 'shared.css']);
  });

  test('an unchanged file keeps its inode (only changed files are replaced)', () => {
    run(site('v1'));
    const before = statSync(path.join(docs, 'assets', 'shared.css')).ino;
    run(site('v2'));
    assert.equal(statSync(path.join(docs, 'assets', 'shared.css')).ino, before);
  });

  test('an unexpected remote command line is ignored (no revision), never executed', () => {
    const res = run(site('v1'), { SSH_ORIGINAL_COMMAND: 'rm -rf /; docs-deploy' });
    assert.equal(res.status, 0, JSON.stringify(res.output));
    assert.equal(res.output.revision, null);
  });

  test('the same archive again is a noop', () => {
    const archive = site('v1');
    assert.equal(run(archive).status, 0);
    const res = run(archive);
    assert.equal(res.status, 0);
    assert.equal(res.output.result, 'noop');
  });

  test('rollback restores the previous version; expect guards a retry; a second rollback goes forward', () => {
    const first = run(site('v1')).output;
    const second = run(site('v2')).output;
    assert.equal(read('index.html'), page('v2'));
    assert.equal(second.previous, first.id);

    const wrong = run(request({ action: 'rollback', expect: first.id }));
    assert.equal(wrong.status, 1);
    assert.equal(wrong.output.result, 'superseded');
    assert.equal(read('index.html'), page('v2'));

    const back = run(request({ action: 'rollback', expect: second.id }));
    assert.equal(back.status, 0, JSON.stringify(back.output));
    assert.equal(back.output.id, first.id);
    assert.equal(read('index.html'), page('v1'));
    assert.equal(read('guide', 'index.html'), page('v1', 'guide v1'));
    assert.deepEqual(assets(), ['app.v1.js', 'app.v2.js', 'shared.css']);
    assert.ok(existsSync(path.join(previousDir(), 'assets', 'app.v2.js')));

    const status = run(request({ action: 'status' })).output;
    assert.equal(status.current.id, first.id);
    assert.equal(status.previous.id, second.id);

    const forward = run(request({ action: 'rollback' }));
    assert.equal(forward.status, 0);
    assert.equal(read('index.html'), page('v2'));
    assert.deepEqual(leftovers(), []);
  });

  test('rollback before the first deploy is refused', () => {
    const res = run(request({ action: 'rollback' }));
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'refused');
    assert.equal(read('index.html'), '<h1>manual</h1>');
  });

  test('rollback to the manual site that was live before the first automated deploy', () => {
    run(site('v1'));
    const res = run(request({ action: 'rollback' }));
    assert.equal(res.status, 0, JSON.stringify(res.output));
    assert.equal(read('index.html'), '<h1>manual</h1>');
    assert.equal(read('stale.html'), 'stale');
    assert.ok(!existsSync(path.join(docs, 'guide')));
  });

  test('a real interruption (process killed between two renames): rollback refused, the snapshot survives, the next deploy heals', () => {
    const first = run(site('v1')).output;
    const crashed = run(site('v2'), {}, { crashAfter: 2 });
    assert.equal(crashed.status, 70, JSON.stringify(crashed.output));
    // Mixed: assets and the guide page of v2, the home page of v1.
    assert.equal(read('index.html'), page('v1'));
    assert.equal(read('guide', 'index.html'), page('v2', 'guide v2'));
    const interrupted = savedState().swapping;
    assert.equal(interrupted.action, 'deploy');
    assert.ok(existsSync(path.join(state, interrupted.snapshot.dir, 'index.html')), 'the snapshot of v1 is kept');

    const refused = run(request({ action: 'rollback' }));
    assert.equal(refused.status, 1);
    assert.match(refused.output.message, /interrupted/);
    assert.equal(run(request({ action: 'status' })).output.interrupted.action, 'deploy');
    // A further run (status above) never deletes the snapshot.
    assert.ok(existsSync(path.join(state, interrupted.snapshot.dir, 'index.html')));

    const healed = run(site('v3'));
    assert.equal(healed.status, 0, JSON.stringify(healed.output));
    assert.equal(healed.output.previous, first.id, 'previous is the last complete version, never the mixed one');
    assert.deepEqual(live(), ['assets', 'guide', 'index.html']);
    assert.equal(read('guide', 'index.html'), page('v3', 'guide v3'));
    assert.deepEqual(assets(), ['app.v1.js', 'app.v3.js', 'shared.css']);
    assert.deepEqual(leftovers(), []);

    const back = run(request({ action: 'rollback' }));
    assert.equal(back.status, 0, JSON.stringify(back.output));
    assert.equal(read('index.html'), page('v1'));
    assert.equal(read('guide', 'index.html'), page('v1', 'guide v1'));
  });

  test('an interrupted rollback is healed by the next deploy too', () => {
    run(site('v1'));
    const second = run(site('v2')).output;
    const crashed = run(request({ action: 'rollback' }), {}, { crashAfter: 1 });
    assert.equal(crashed.status, 70);
    assert.equal(savedState().swapping.action, 'rollback');
    const healed = run(site('v3'));
    assert.equal(healed.status, 0, JSON.stringify(healed.output));
    assert.equal(healed.output.previous, second.id, 'previous is v2, complete in the snapshot');
    assert.equal(run(request({ action: 'rollback' })).status, 0);
    assert.equal(read('index.html'), page('v2'));
    assert.equal(read('guide', 'index.html'), page('v2', 'guide v2'));
  });

  test('a concurrent reader never misses a page or an asset its page references', async () => {
    const extra = Array.from({ length: 20 }, (_, i) => ({ name: `./p${i}.html`, data: 'x' }));
    assert.equal(run(site('v1', extra)).status, 0);
    const child = spawn('python3', harnessArgs({ delayMs: 25 }), { env: env() });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    const exited = new Promise((resolve) => child.on('close', resolve));
    child.stdin.end(site('v2', extra.map((e) => ({ ...e, data: 'y' }))));
    let done = false;
    exited.then(() => (done = true));
    const seen = new Set();
    let reads = 0;
    while (!done) {
      for (const rel of ['index.html', 'guide/index.html']) {
        const html = read(rel);
        const asset = html.match(/\/assets\/(app\.v\d\.js)/)[1];
        assert.ok(existsSync(path.join(docs, 'assets', asset)), `${rel} references ${asset}, which is missing`);
        seen.add(asset);
      }
      for (let i = 0; i < 20; i++) assert.ok(['x', 'y'].includes(read(`p${i}.html`)));
      read('assets', 'shared.css');
      reads += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(await exited, 0, stdout);
    assert.ok(reads > 10, `only ${reads} reads during the deploy`);
    assert.deepEqual([...seen].sort(), ['app.v1.js', 'app.v2.js']);
  });

  test('every extracted file is fsynced before the state that refers to it is written', () => {
    run(site('v1'));
    const trace = path.join(base, 'trace.json');
    const res = run(site('v2'), {}, { trace });
    assert.equal(res.status, 0, JSON.stringify(res.output));
    const events = JSON.parse(readFileSync(trace, 'utf8'));
    const firstState = events.findIndex(([kind]) => kind === 'state');
    assert.deepEqual(events.filter(([kind]) => kind === 'state').map(([, swapping]) => swapping), [true, false], 'swap begun, then ended');
    const synced = new Set(events.slice(0, firstState).filter(([kind]) => kind === 'fsync').map(([, inode]) => inode));
    // Renames keep the inode: every file installed from the archive was fsynced before the swap began.
    const changed = savedState().current.files.filter((rel) => {
      const before = path.join(previousDir(), rel);
      return !existsSync(before) || readFileSync(before, 'utf8') !== read(...rel.split('/')); // unchanged: the live file was kept
    });
    assert.deepEqual(changed.sort(), ['assets/app.v2.js', 'guide/index.html', 'index.html']);
    for (const rel of changed) assert.ok(synced.has(statSync(path.join(docs, rel)).ino), `${rel} was not fsynced before state.json`);
  });

  test('a manual first deploy: the live files are fsynced, then the snapshot and its entry in the state directory, before `swapping`', () => {
    const manual = ['index.html', 'stale.html', 'assets/old.js'];
    const inodes = new Map(manual.map((rel) => [rel, statSync(path.join(docs, rel)).ino]));
    const trace = path.join(base, 'trace.json');
    const res = run(site('v1'), {}, { trace });
    assert.equal(res.status, 0, JSON.stringify(res.output));
    const events = JSON.parse(readFileSync(trace, 'utf8'));
    const swapping = events.findIndex(([kind, value]) => kind === 'state' && value === true);
    assert.ok(swapping > 0, 'swapping was written');
    const before = events.slice(0, swapping);
    const synced = new Set(before.filter(([kind]) => kind === 'fsync').map(([, inode]) => inode));
    for (const [rel, inode] of inodes) assert.ok(synced.has(inode), `the hand-deployed ${rel} was not fsynced before the snapshot was recorded`);
    const snapshotDir = previousDir();
    assert.deepEqual(manual.map((rel) => statSync(path.join(snapshotDir, rel)).ino), [...inodes.values()], 'the snapshot links the very inodes that were fsynced');
    const lastSnapshotDir = before.findLastIndex(([kind, dir]) => kind === 'dir' && (dir === snapshotDir || dir.startsWith(`${snapshotDir}/`)));
    const stateDirSync = before.findLastIndex(([kind, dir]) => kind === 'dir' && dir === state);
    assert.ok(lastSnapshotDir >= 0, 'the snapshot directories were fsynced before swapping');
    assert.ok(stateDirSync > lastSnapshotDir, 'the state directory (the snapshot\'s entry) was fsynced after the snapshot and before swapping');
  });

  test('an unchanged live file that is kept (not replaced by the fsynced copy) has its data fsynced before the replacement ends', () => {
    run(site('v1'));
    const kept = savedState().current.files.filter((rel) => !['assets/app.v2.js', 'guide/index.html', 'index.html'].includes(rel) && !rel.startsWith('assets/app.v1'));
    assert.ok(kept.length > 0, 'v1 and v2 share files');
    const inodes = kept.map((rel) => statSync(path.join(docs, rel)).ino);
    const trace = path.join(base, 'trace.json');
    const res = run(site('v2'), {}, { trace });
    assert.equal(res.status, 0, JSON.stringify(res.output));
    const events = JSON.parse(readFileSync(trace, 'utf8'));
    const done = events.findIndex(([kind, value]) => kind === 'state' && value === false);
    const synced = new Set(events.slice(0, done).filter(([kind]) => kind === 'fsync').map(([, inode]) => inode));
    kept.forEach((rel, i) => {
      assert.equal(statSync(path.join(docs, rel)).ino, inodes[i], `${rel} kept its inode`);
      assert.ok(synced.has(inodes[i]), `${rel} was not fsynced before the replacement ended`);
    });
  });

  test('a manual publish after an automated deploy: the next deploy snapshots it whole (its own assets too), so rollback restores working pages', () => {
    assert.equal(run(site('v1')).status, 0);
    // Published by hand over v1: a new page and a new hashed asset it references.
    writeFileSync(path.join(docs, 'assets', 'app.manual.js'), 'manual');
    writeFileSync(path.join(docs, 'index.html'), page('manual'));
    writeFileSync(path.join(docs, 'extra.html'), 'by hand');
    const res = run(site('v2'));
    assert.equal(res.status, 0, JSON.stringify(res.output));
    assert.equal(res.output.previous, null, 'the replaced version is an unknown (manual) one');
    for (const rel of ['index.html', 'extra.html', 'assets/app.manual.js', 'assets/app.v1.js']) assert.ok(existsSync(path.join(previousDir(), rel)), `${rel} in the rollback copy`);
    assert.ok(existsSync(path.join(docs, 'assets', 'app.manual.js')), 'the manual version\'s asset is kept for open pages');
    const back = run(request({ action: 'rollback' }));
    assert.equal(back.status, 0, JSON.stringify(back.output));
    assert.equal(read('index.html'), page('manual'));
    assert.equal(read('assets', 'app.manual.js'), 'manual', 'the restored page finds its asset');
    assert.equal(read('extra.html'), 'by hand');
  });

  test('the same archive again over a manual publish is installed, not a noop', () => {
    const archive = site('v1');
    assert.equal(run(archive).status, 0);
    writeFileSync(path.join(docs, 'index.html'), '<h1>edited by hand</h1>');
    const res = run(archive);
    assert.equal(res.status, 0, JSON.stringify(res.output));
    assert.equal(res.output.result, 'done');
    assert.equal(read('index.html'), page('v1'));
    assert.equal(run(archive).output.result, 'noop', 'untouched since: a noop again');
    writeFileSync(path.join(docs, 'stray.html'), 'added by hand');
    assert.equal(run(archive).output.result, 'done', 'a file added by hand is drift too');
    assert.ok(!existsSync(path.join(docs, 'stray.html')));
  });

  test('a FIFO in the tree to snapshot is refused, never waited on', { skip: process.platform === 'win32' }, () => {
    run(site('v1'));
    const fifo = spawnSync('mkfifo', [path.join(docs, 'pipe')]);
    if (fifo.status !== 0) return;
    const res = run(site('v2'));
    assert.equal(res.status, 1, JSON.stringify(res.output));
    assert.match(JSON.stringify(res.output), /not a regular file/);
    assert.equal(read('index.html'), page('v1'), 'nothing changed');
  });

  test('production reads no test variables: the old fault-injection names change nothing', () => {
    const source = readFileSync(SCRIPT, 'utf8');
    assert.doesNotMatch(source, /FOLIWAKE_DOCS_TEST|_TEST_/);
    run(site('v1'));
    const res = run(site('v2'), { FOLIWAKE_DOCS_TEST_CRASH_AFTER: '1', FOLIWAKE_DOCS_TEST_DELAY_MS: 'not-a-number' });
    assert.equal(res.status, 0, JSON.stringify(res.output));
    assert.equal(read('index.html'), page('v2'));
    assert.equal(savedState().swapping, undefined);
  });

  test('the lock file is never followed through a symlink (no truncation of its target)', () => {
    const victim = path.join(base, 'victim');
    writeFileSync(victim, 'keep me');
    symlinkSync(victim, path.join(state, '.lock'));
    const res = run(site('v1'));
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'refused');
    assert.match(res.output.message, /\.lock/);
    assert.equal(readFileSync(victim, 'utf8'), 'keep me');
    assert.equal(read('index.html'), '<h1>manual</h1>');
  });

  test('a symlinked state directory (or docs root) is refused', () => {
    const real = path.join(base, 'real-state');
    mkdirSync(real);
    rmSync(state, { recursive: true });
    symlinkSync(real, state);
    const res = run(site('v1'));
    assert.equal(res.status, 1);
    assert.match(res.output.message, /without symlinks/);
    assert.equal(read('index.html'), '<h1>manual</h1>');
  });

  test('the state directory must exist (and be on the same filesystem)', () => {
    rmSync(state, { recursive: true });
    const res = run(site('v1'));
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'refused');
    assert.equal(read('index.html'), '<h1>manual</h1>');
  });
});

describe('docs-deploy.py: the archive is checked before anything changes', { skip: NO_PYTHON || DOCS.skip }, () => {
  const refused = (input, pattern, env = {}) => {
    const res = run(input, env);
    assert.equal(res.status, 1, JSON.stringify(res.output));
    assert.equal(res.output.result, 'refused');
    assert.match(res.output.message, pattern);
    assert.deepEqual(live(), ['assets', 'index.html', 'stale.html']);
    assert.equal(read('index.html'), '<h1>manual</h1>');
    assert.deepEqual(leftovers(), []);
    assert.ok(!existsSync(path.join(base, 'evil')));
  };

  test('path traversal with ..', () => refused(site('v1', [{ name: '../evil', data: 'x' }]), /unsafe path/));
  test('traversal inside a path', () => refused(site('v1', [{ name: 'guide/../../evil', data: 'x' }]), /unsafe path/));
  test('absolute path', () => refused(site('v1', [{ name: '/tmp/evil', data: 'x' }]), /unsafe path/));
  test('symlink', () => refused(site('v1', [{ name: 'link', type: 'symlink', target: '/etc/passwd' }]), /symlink/));
  test('symlinked directory', () => refused(site('v1', [{ name: 'out', type: 'symlink', target: '..' }]), /symlink/));
  test('hard link', () => refused(site('v1', [{ name: 'hard', type: 'link', target: 'index.html' }]), /hard link/));
  test('device', () => refused(site('v1', [{ name: 'null', type: 'chr' }]), /device/));
  test('PAX 1.0 sparse file (a 1-GiB bomb in a few bytes)', () => refused(site('v1', [{ name: 'bomb', type: 'sparse10' }]), /sparse/));
  test('PAX 0.1 sparse file', () => refused(site('v1', [{ name: 'bomb', type: 'sparse01' }]), /sparse/));
  test('old GNU sparse member', () => refused(site('v1', [{ name: 'bomb', type: 'gnusparse' }]), /sparse|only regular files/));
  test('fifo', () => refused(site('v1', [{ name: 'pipe', type: 'fifo' }]), /only regular files/));
  test('duplicate entry', () => refused(site('v1', [{ name: 'index.html', data: 'again' }]), /duplicate/));
  test('a file and a directory with the same name', () => refused(site('v1', [{ name: 'guide/index.html/x', data: 'x' }]), /inside a file|both/));
  test('backslash and control characters', () => refused(site('v1', [{ name: 'a\\b', data: 'x' }]), /unsafe path/));
  test('no index.html', () => refused(tarGz([{ name: 'assets', type: 'dir' }, { name: 'assets/a.js', data: 'x' }]), /index\.html/));
  test('no assets/', () => refused(tarGz([{ name: 'index.html', data: 'x' }]), /assets/));
  test('too many entries', () => refused(site('v1'), /more than 3 entries/, { FOLIWAKE_DOCS_MAX_FILES: '3' }));
  test('too large compressed', () => refused(site('v1', [{ name: 'noise', data: 'x'.repeat(5000) }]), /larger than 200 bytes compressed/, { FOLIWAKE_DOCS_MAX_COMPRESSED: '200' }));
  test('decompression bomb (expanded limit)', () => {
    const bomb = site('v1', [{ name: 'bomb', zeros: 8 * 1024 * 1024 }]);
    assert.ok(bomb.length < 64 * 1024);
    refused(bomb, /expands to more than/, { FOLIWAKE_DOCS_MAX_EXPANDED: String(1024 * 1024) });
  });
  test('data after the gzip stream', () => refused(site('v1', [], 'trailing'), /after the end of the gzip stream/));
  test('truncated archive', () => {
    const archive = site('v1');
    refused(archive.subarray(0, archive.length - 20), /truncated|not a valid|not valid/);
  });
  test('not gzip and not JSON', () => refused(Buffer.from('hello'), /gzip archive or a JSON object/));
  test('unknown action', () => refused(request({ action: 'deploy' }), /invalid action/));
  test('invalid expect', () => refused(request({ action: 'rollback', expect: '../x' }), /invalid expect/));
});

describe('docs.yml publish job (static checks)', () => {
  const text = readFileSync(path.join(ROOT, '.github/workflows/docs.yml'), 'utf8');
  const workflow = YAML.parse(text);
  const publish = workflow.jobs.publish;

  test('inert unless DOCS_PUBLISH_ENABLED is true; only main, never pull requests or forks', () => {
    const condition = publish.if.replace(/\s+/g, ' ');
    assert.match(condition, /vars\.DOCS_PUBLISH_ENABLED == 'true'/);
    assert.match(condition, /!github\.event\.repository\.fork/);
    assert.match(condition, /github\.ref == 'refs\/heads\/main'/);
    assert.match(condition, /github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'/);
    // All conditions are ANDed at the top level: no `||` outside the event-name group.
    assert.doesNotMatch(condition.replace(/\(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\)/, ''), /\|\|/);
    assert.equal(publish.needs, 'build');
    assert.equal(publish.environment, 'docs');
  });

  test('push trigger is main only; pull requests never reach the publish job', () => {
    assert.deepEqual(workflow.on.push.branches, ['main']);
    assert.ok(!('pull_request_target' in workflow.on));
  });

  test('minimal permissions: none at the top, contents: read in each job', () => {
    assert.deepEqual(workflow.permissions, {});
    for (const [name, job] of Object.entries(workflow.jobs)) assert.deepEqual(job.permissions, { contents: 'read' }, name);
  });

  test('secrets are used only by the publish job', () => {
    const { publish: _, ...others } = workflow.jobs;
    assert.doesNotMatch(JSON.stringify(others), /secrets\./);
    const used = [...JSON.stringify(publish).matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]).sort();
    assert.deepEqual([...new Set(used)], ['DOCS_KNOWN_HOSTS', 'DOCS_SSH_KEY', 'DOCS_SSH_TARGET']);
  });

  test('every action is pinned by commit; checkout keeps no credentials', () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps) {
        if (!step.uses) continue;
        assert.match(step.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, step.uses);
        if (step.uses.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
      }
    }
  });

  test('builds with base /, packs deterministically, pipes to the forced command with strict host keys', () => {
    const script = publish.steps.map((s) => s.run || '').join('\n');
    assert.match(script, /vitepress build --base \//);
    assert.match(script, /--sort=name/);
    assert.match(script, /--mtime=/);
    assert.match(script, /gzip -n/);
    assert.match(script, /StrictHostKeyChecking=yes/);
    assert.match(script, /"docs-deploy \$SHA"/);
    assert.ok(publish.steps.at(-1).if === 'always()' && /rm -f ~\/\.ssh\/docs_deploy/.test(publish.steps.at(-1).run));
  });
});
