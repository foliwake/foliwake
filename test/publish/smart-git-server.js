// A Git repository host for tests: every repository of `root` over Git's smart HTTP protocol, on loopback, by
// Git's own `git http-backend`. Like a real host it sends only what the client says it does not have.
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

const BACKEND = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');

/** The backend's answer: header lines, an empty line, the body. */
function sendAnswer(res, answer) {
  const end = answer.indexOf('\r\n\r\n');
  const headers = answer.subarray(0, end).toString('latin1').split('\r\n');
  let status = 200;
  for (const line of headers) {
    const [name, value] = line.split(/:\s*/, 2);
    if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
    else res.setHeader(name, value);
  }
  res.writeHead(status);
  res.end(answer.subarray(end + 4));
}

function backendEnv(root, req, { oldProtocol }) {
  const url = new URL(req.url, 'http://x');
  return {
    PATH: process.env.PATH,
    GIT_PROJECT_ROOT: root,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: decodeURIComponent(url.pathname),
    QUERY_STRING: url.search.slice(1),
    REQUEST_METHOD: req.method,
    CONTENT_TYPE: req.headers['content-type'] ?? '',
    HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
    // Protocol version 2 answers a request for any commit; the old one only for the tips of branches and tags.
    ...(oldProtocol ? {} : { GIT_PROTOCOL: req.headers['git-protocol'] ?? '' }),
  };
}

/** Answers `{ url, close }`; `oldProtocol`: a host that refuses a commit which is no tip. */
export async function startGitServer(root, options = {}) {
  const server = http.createServer((req, res) => {
    const backend = spawn(BACKEND, [], { env: backendEnv(root, req, options) });
    const pieces = [];
    backend.stdout.on('data', (piece) => pieces.push(piece));
    backend.stdin.on('error', () => {});
    backend.once('close', () => sendAnswer(res, Buffer.concat(pieces)));
    req.pipe(backend.stdin);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
