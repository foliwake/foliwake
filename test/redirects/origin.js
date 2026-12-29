import http from 'node:http';
import { startOrigin } from '@foliwake/origin/server';

export function requester(t, server) {
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return (path, headers = {}, method = 'GET') =>
    new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, path, headers, method }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const { date, connection, ...headers } = response.headers;
          resolve({ status: response.statusCode, headers, body: Buffer.concat(chunks).toString() });
        });
      });
      request.on('error', reject);
      request.end();
    });
}

export async function origin(t, store, options = {}) {
  return requester(t, await startOrigin({ port: 0, store, log() {}, ...options }));
}
