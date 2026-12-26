// The built dashboard's files, sent as they are: only those its Vite manifest names (start-files.ts uiFiles).
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import { CONTENT_TYPES } from './start-files.js';

export interface UiFiles {
  dir: string;
  files: ReadonlySet<string>;
}

export async function sendUiFile(ui: UiFiles, req: IncomingMessage, res: ServerResponse, pathname: string) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.end();
    return;
  }
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!ui.files.has(name)) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
    return;
  }
  const bytes = await readFile(path.join(ui.dir, name));
  res.statusCode = 200;
  res.setHeader('Content-Type', CONTENT_TYPES[path.extname(name)] ?? 'application/octet-stream');
  res.setHeader('Content-Length', bytes.length);
  res.end(req.method === 'HEAD' ? undefined : bytes);
}
