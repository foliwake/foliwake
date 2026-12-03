// A local OTLP/HTTP collector for the trace tests: it accepts POST /v1/traces (JSON, as the
// engine's exporter sends it) and keeps every span with its resource.
import { createServer } from 'node:http';

/** Starts the receiver on a free loopback port: { spans, names(), url, close() }. */
export async function otlpReceiver() {
  const spans = [];
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/traces') {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      for (const resource of body.resourceSpans) {
        for (const scope of resource.scopeSpans) {
          for (const span of scope.spans) spans.push({ ...span, resource: resource.resource });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    spans,
    names: () => spans.map((span) => span.name),
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
