// Local forge emulator for the acquisition tests (ported from the spike's
// emulator/server.ts; TEST-ONLY: it runs the real `git` — `http-backend`,
// `ls-tree`, `cat-file`, `archive` — which production code never does).
//
// One HTTPS server on 127.0.0.1, routed by the Host header; the engine
// reaches it through the acquisition test seam (fixed provider host names
// mapped to this port, the test certificate as CA):
//   github.com                 smart HTTP (protocol v2 ls-refs) via git http-backend
//   api.github.com             /repos/{o}/{r}[/git/commits|trees|blobs/{sha}|/contents/{path}|/tarball/{sha}]
//   codeload.github.com        /{o}/{r}/legacy.tar.gz/{sha} (git archive | gzip)
//   raw.githubusercontent.com  /{o}/{r}/{sha}/{path}
//   gitlab.com, gitlab.example.test  smart HTTP + /api/v4/projects/{id}/repository/{tree,blobs/{sha}/raw,archive.tar.gz}
// Repositories: <root>/<project>.git (bare), built with `Repos`.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, symlink, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import { startHttps } from './helpers.js';

const exec = promisify(execFile);
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2026-10-20T12:00:00Z', GIT_COMMITTER_DATE: '2026-10-20T12:00:00Z' };

async function git(args, { input, encoding = 'utf8' } = {}) {
  const env = { ...process.env, ...GIT_ENV };
  if (input === undefined) return (await exec('git', args, { env, encoding, maxBuffer: 256 * 1024 * 1024 })).stdout;
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, { env });
    const out = [];
    p.stdout.on('data', (c) => out.push(c));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out).toString(encoding)) : reject(new Error(`git ${args[2] ?? ''} failed`))));
    p.stdin.end(input);
  });
}

/**
 * Repositories under `root`: each project is a bare repository plus a work
 * tree; `commit()` writes files ({ path: text | Buffer | { mode: '100755', data } |
 * { symlink: target } | { gitlink: oid } | null (delete) }) and returns the commit id.
 */
export class Repos {
  constructor(root) {
    this.root = root;
  }
  gitDir(project) {
    return path.join(this.root, `${project}.git`);
  }
  #work(project) {
    return path.join(this.root, 'work', project);
  }
  #g(project, ...args) {
    return git(['--git-dir', this.gitDir(project), '--work-tree', this.#work(project), ...args]);
  }
  async create(project, files, { branch = 'main' } = {}) {
    await mkdir(this.gitDir(project), { recursive: true });
    await mkdir(this.#work(project), { recursive: true });
    await git(['init', '-q', '--bare', '-b', branch, this.gitDir(project)]);
    await git(['--git-dir', this.gitDir(project), 'config', 'core.precomposeunicode', 'false']);
    await git(['--git-dir', this.gitDir(project), 'config', 'core.symlinks', 'true']);
    return this.commit(project, files);
  }
  #indexOnly = new Map();
  async commit(project, files, message = 'change') {
    const work = this.#work(project);
    const gitlinks = [];
    const indexOnly = this.#indexOnly.get(project) ?? new Map();
    this.#indexOnly.set(project, indexOnly);
    for (const [rel, value] of Object.entries(files)) {
      const file = path.join(work, rel);
      indexOnly.delete(rel);
      if (typeof value === 'object' && value !== null && !Buffer.isBuffer(value) && value.indexOnly !== undefined) {
        // Names a case-insensitive file system cannot hold side by side: written with plumbing only.
        indexOnly.set(rel, (await git(['--git-dir', this.gitDir(project), 'hash-object', '-w', '--stdin'], { input: value.indexOnly })).trim());
        continue;
      }
      await rm(file, { recursive: true, force: true });
      if (value === null) {
        await this.#g(project, 'rm', '-q', '--cached', '--ignore-unmatch', '-r', '--', rel);
        continue;
      }
      await mkdir(path.dirname(file), { recursive: true });
      if (typeof value === 'object' && !Buffer.isBuffer(value) && value.gitlink) gitlinks.push([rel, value.gitlink]);
      else if (typeof value === 'object' && !Buffer.isBuffer(value) && value.symlink) await symlink(value.symlink, file);
      else if (typeof value === 'object' && !Buffer.isBuffer(value) && value.mode) {
        await writeFile(file, value.data);
        await chmod(file, value.mode === '100755' ? 0o755 : 0o644);
      } else await writeFile(file, value);
    }
    await this.#g(project, 'add', '-A');
    for (const [rel, oid] of gitlinks) await this.#g(project, 'update-index', '--add', '--cacheinfo', `160000,${oid},${rel}`);
    for (const [rel, oid] of indexOnly) await this.#g(project, 'update-index', '--add', '--cacheinfo', `100644,${oid},${rel}`);
    await this.#g(project, 'commit', '-q', '--allow-empty', '-m', message);
    return (await this.#g(project, 'rev-parse', 'HEAD')).trim();
  }
  async head(project) {
    return (await this.#g(project, 'rev-parse', 'HEAD')).trim();
  }
  /** `git ls-tree -r -t -l` of `folder` at `commit`: folder-relative rows (the expected listing). */
  async lsTree(project, commit, folder = '') {
    const out = await git(['--git-dir', this.gitDir(project), 'ls-tree', '-r', '-t', '-l', '-z', folder ? `${commit}:${folder}` : `${commit}^{tree}`]);
    return out
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        const [mode, type, oid, size] = line.slice(0, tab).split(/\s+/);
        return { path: line.slice(tab + 1), mode, type, oid, size: size === '-' ? null : Number(size) };
      });
  }
  async blob(project, oid) {
    return git(['--git-dir', this.gitDir(project), 'cat-file', 'blob', oid], { encoding: 'buffer' });
  }
  async treeOf(project, commit, folder = '') {
    return (await git(['--git-dir', this.gitDir(project), 'rev-parse', folder ? `${commit}:${folder}` : `${commit}^{tree}`])).trim();
  }
}

/**
 * Starts the emulator. Options: `repos` (Repos), `private` (project → token),
 * `treeMaxEntries` (GitHub recursive-tree truncation), `gitlabPagination`
 * ('keyset' | 'offset'), `hook(req, res, info)` (return true when handled:
 * fault injection). `stats.hits`: every request (host, method, path without
 * query, auth header present).
 */
export async function startEmulator(options) {
  const repos = options.repos;
  const stats = { hits: [], signed: [] };
  const priv = options.private ?? {};
  const json = (res, status, value, headers = {}) => {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length, ...headers });
    res.end(body);
  };
  const ghRate = () => ({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(options.ghRemaining ?? 4999), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600), 'x-ratelimit-resource': 'core' });
  const exists = async (project) => {
    try {
      await git(['--git-dir', repos.gitDir(project), 'rev-parse', '--git-dir']);
      return true;
    } catch {
      return false;
    }
  };
  const tokenOf = (req) => {
    const auth = String(req.headers.authorization ?? '');
    if (auth.startsWith('Bearer ')) return auth.slice(7);
    if (auth.startsWith('Basic ')) return Buffer.from(auth.slice(6), 'base64').toString().split(':').slice(1).join(':');
    return String(req.headers['private-token'] ?? '') || null;
  };
  const allowed = (req, project) => !priv[project] || tokenOf(req) === priv[project];
  const cat = async (project, rev) => {
    try {
      const type = (await git(['--git-dir', repos.gitDir(project), 'cat-file', '-t', rev])).trim();
      return { type, data: await git(['--git-dir', repos.gitDir(project), 'cat-file', type === 'tree' ? '-p' : type, rev], { encoding: 'buffer' }) };
    } catch {
      return null;
    }
  };
  const lsTree = async (project, treeish, recursive) => {
    const out = await git(['--git-dir', repos.gitDir(project), 'ls-tree', '-l', '-z', ...(recursive ? ['-r', '-t'] : []), treeish]);
    return out
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        const [mode, type, sha, size] = line.slice(0, tab).split(/\s+/);
        return { path: line.slice(tab + 1), mode, type, sha, size: size === '-' ? undefined : Number(size) };
      });
  };
  const archive = (res, project, sha, prefix, sub) => {
    const p = spawn('git', ['--git-dir', repos.gitDir(project), 'archive', '--format=tar', `--prefix=${prefix}`, sha, ...(sub ? ['--', sub] : [])], { env: { ...process.env, ...GIT_ENV } });
    res.writeHead(200, { 'content-type': 'application/x-gzip' });
    p.stdout.pipe(zlib.createGzip()).pipe(res);
  };
  const backend = (req, res, pathInfo, query) => {
    const env = { PATH: process.env.PATH, GIT_PROJECT_ROOT: repos.root, GIT_HTTP_EXPORT_ALL: '1', REQUEST_METHOD: req.method, PATH_INFO: pathInfo, QUERY_STRING: query, CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_ADDR: '127.0.0.1', ...GIT_ENV, ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}), ...(req.headers['content-length'] ? { CONTENT_LENGTH: String(req.headers['content-length']) } : {}) };
    const p = spawn('git', ['http-backend'], { env });
    req.pipe(p.stdin);
    let head = Buffer.alloc(0);
    let done = false;
    p.stdout.on('data', (c) => {
      if (done) return void res.write(c);
      head = Buffer.concat([head, c]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      done = true;
      let status = 200;
      const headers = {};
      for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
        const i = line.indexOf(':');
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = Number(v.split(' ')[0]);
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    p.on('close', () => res.end());
  };

  const server = await startHttps(async (req, res, host) => {
    const url = new URL(req.url, `https://${host}`);
    const p = decodeURIComponent(url.pathname);
    const info = { host, method: req.method, path: p, query: url.searchParams, auth: Boolean(req.headers.authorization || req.headers['private-token']) };
    stats.hits.push({ host, method: req.method, path: p, auth: info.auth });
    if (options.hook && (await options.hook(req, res, info))) return;

    // ---- smart HTTP (both forges)
    const smart = /^\/(.+)\.git\/git-upload-pack$/.exec(p);
    if (smart && (host === 'github.com' || host.startsWith('gitlab'))) {
      const project = smart[1];
      if (!(await exists(project))) return json(res, 404, { message: 'Not Found' });
      if (!allowed(req, project)) return res.writeHead(req.headers.authorization ? 404 : 401, { 'www-authenticate': 'Basic realm="x"' }).end();
      return backend(req, res, `/${project}.git/git-upload-pack`, url.search.slice(1));
    }

    // ---- GitHub REST
    if (host === 'api.github.com') {
      const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(p);
      if (!m) return json(res, 404, { message: 'Not Found' }, ghRate());
      const project = m[1];
      const rest = m[2] ?? '';
      if (!(await exists(project)) || !allowed(req, project)) return json(res, 404, { message: 'Not Found' }, ghRate());
      if (rest === '') return json(res, 200, { full_name: project, size: options.repoSizeKb ?? 100 }, ghRate());
      let r = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest);
      if (r) {
        const o = await cat(project, r[1]);
        if (!o || o.type !== 'commit') return json(res, 404, { message: 'Not Found' }, ghRate());
        return json(res, 200, { sha: r[1], tree: { sha: /^tree ([0-9a-f]{40})$/m.exec(o.data.toString())[1] } }, ghRate());
      }
      r = /^\/contents\/?(.*)$/.exec(rest);
      if (r) {
        const ref = url.searchParams.get('ref');
        const dir = r[1].replace(/\/$/, '');
        let list;
        try {
          list = await lsTree(project, dir ? `${ref}:${dir}` : `${ref}^{tree}`, false);
        } catch {
          return json(res, 404, { message: 'Not Found' }, ghRate());
        }
        return json(res, 200, list.map((e) => ({ name: e.path, path: dir ? `${dir}/${e.path}` : e.path, sha: e.sha, size: e.size ?? 0, type: e.type === 'tree' ? 'dir' : e.type === 'commit' ? 'submodule' : e.mode === '120000' ? 'symlink' : 'file' })), ghRate());
      }
      r = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest);
      if (r) {
        const recursive = url.searchParams.get('recursive') !== null;
        let entries;
        try {
          entries = await lsTree(project, r[1], recursive);
        } catch {
          return json(res, 404, { message: 'Not Found' }, ghRate());
        }
        const max = options.treeMaxEntries ?? 100_000;
        const truncated = entries.length > max;
        return json(res, 200, { sha: r[1], tree: entries.slice(0, max).map((e) => ({ path: e.path, mode: e.mode, type: e.type, sha: e.sha, ...(e.type === 'blob' ? { size: e.size } : {}) })), truncated }, ghRate());
      }
      r = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest);
      if (r) {
        const o = await cat(project, r[1]);
        if (!o || o.type !== 'blob') return json(res, 404, { message: 'Not Found' }, ghRate());
        res.writeHead(200, { 'content-type': 'application/vnd.github.raw', 'content-length': o.data.length, ...ghRate() });
        return res.end(o.data);
      }
      r = /^\/tarball\/([0-9a-f]{40})$/.exec(rest);
      if (r) {
        const token = `SIGNED${randomBytes(12).toString('hex')}`;
        stats.signed.push(token);
        res.writeHead(302, { location: `https://codeload.github.com/${project}/legacy.tar.gz/${r[1]}?token=${token}`, ...ghRate() });
        return res.end();
      }
      return json(res, 404, { message: 'Not Found' }, ghRate());
    }
    if (host === 'codeload.github.com') {
      const m = /^\/([^/]+)\/([^/]+)\/legacy\.tar\.gz\/([0-9a-f]{40})$/.exec(p);
      if (!m) return json(res, 404, {});
      const project = `${m[1]}/${m[2]}`;
      const token = url.searchParams.get('token');
      if (priv[project] && !stats.signed.includes(token)) return json(res, 403, { message: 'bad token' });
      if (!(await exists(project))) return json(res, 404, {});
      return archive(res, project, m[3], `${m[1]}-${m[2]}-${m[3].slice(0, 7)}/`, null);
    }
    if (host === 'raw.githubusercontent.com') {
      const m = /^\/([^/]+\/[^/]+)\/([0-9a-f]{40})\/(.+)$/.exec(p);
      if (!m) return json(res, 404, {});
      if (!allowed(req, m[1])) return res.writeHead(404).end('404: Not Found');
      const o = await cat(m[1], `${m[2]}:${m[3]}`);
      if (!o || o.type !== 'blob') return res.writeHead(404).end('404: Not Found');
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': o.data.length });
      return res.end(o.data);
    }

    // ---- GitLab REST
    if (host.startsWith('gitlab')) {
      const m = /^\/api\/v4\/projects\/([^/]+)\/repository\/(.+)$/.exec(url.pathname);
      if (!m) return json(res, 404, { message: '404 Not Found' });
      const project = decodeURIComponent(m[1]);
      const what = m[2];
      if (!(await exists(project)) || !allowed(req, project)) return json(res, 404, { message: '404 Project Not Found' });
      const rate = { 'ratelimit-limit': '2000', 'ratelimit-remaining': String(options.glRemaining ?? 1999), 'ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60) };
      if (what === 'tree') {
        const ref = url.searchParams.get('ref');
        const dir = url.searchParams.get('path') ?? '';
        const recursive = url.searchParams.get('recursive') === 'true';
        let list;
        try {
          list = await lsTree(project, dir ? `${ref}:${dir}` : `${ref}^{tree}`, recursive);
        } catch {
          return json(res, 404, { message: '404 Tree Not Found' }, rate);
        }
        const all = list.map((e) => ({ id: e.sha, name: e.path.slice(e.path.lastIndexOf('/') + 1), type: e.type, path: dir ? `${dir}/${e.path}` : e.path, mode: e.mode }));
        const per = Number(url.searchParams.get('per_page') ?? 20);
        const keyset = (options.gitlabPagination ?? 'keyset') === 'keyset' && url.searchParams.get('pagination') === 'keyset';
        let start = 0;
        if (keyset && url.searchParams.get('page_token')) start = Number(Buffer.from(url.searchParams.get('page_token'), 'base64url').toString());
        else if (!keyset) start = (Number(url.searchParams.get('page') ?? 1) - 1) * per;
        const page = all.slice(start, start + per);
        const more = start + per < all.length;
        const headers = { ...rate };
        if (more && keyset) {
          const next = new URL(url);
          next.searchParams.set('page_token', Buffer.from(String(start + per)).toString('base64url'));
          headers.link = `<${next.href}>; rel="next"`;
        } else if (more) headers['x-next-page'] = String(start / per + 2);
        return json(res, 200, page, headers);
      }
      const b = /^blobs\/([0-9a-f]{40})\/raw$/.exec(what);
      if (b) {
        const o = await cat(project, b[1]);
        if (!o || o.type !== 'blob') return json(res, 404, { message: '404 Blob Not Found' }, rate);
        res.writeHead(200, { 'content-type': 'text/plain', ...rate });
        return res.end(o.data);
      }
      if (what === 'archive.tar.gz') {
        const sha = url.searchParams.get('sha');
        const sub = url.searchParams.get('path');
        if (sub && !(await cat(project, `${sha}:${sub}`))) return json(res, 404, { message: '404 File Not Found' });
        const name = project.split('/').pop();
        return archive(res, project, sha, `${name}-${sha}-${sha}${sub ? `-${sub.replace(/\//g, '-')}` : ''}/`, sub);
      }
      return json(res, 404, { message: '404 Not Found' });
    }
    return json(res, 404, { message: 'unknown host' });
  });
  return { ...server, stats, repos };
}
