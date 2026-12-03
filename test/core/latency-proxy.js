// A proxy in front of the local store that waits `ms` before every request (the dev server's R2-like
// store answers in about 55–70 ms, the local store in about 1 ms). Headers, and so signatures, pass
// unchanged. Used by the one-page preview budget test, the author view test and bench/preview-pages-measure.js.
// `requests` lists the method and path of every request (the author view checks it writes nothing).
import http from 'node:http';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} target the store endpoint @param {number} ms */
export async function latencyProxy(target, ms) {
  const to = new URL(target);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url });
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      await sleep(ms);
      const options = { host: to.hostname, port: to.port, method: req.method, path: req.url, headers: req.headers };
      const out = http.request(options, (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      });
      out.on('error', (error) => res.destroy(error));
      out.end(Buffer.concat(chunks));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return { endpoint, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
