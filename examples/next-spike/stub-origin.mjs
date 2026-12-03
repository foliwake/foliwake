// Stub Foliwake origin (plain/2 + a code release with relative chunks, CSS, font and image).
import http from 'node:http';
export const CD = 'cd_' + 'ab'.repeat(32);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const files = {
  [`/code/${CD}/scripts/blocks.js`]: ['text/javascript', `import { label } from './chunk-a.js';
export const BLOCKS_CONTRACT = { major: 2, minor: 0, eventPrefix: 'spike' };
export function mountBlocks(container, host) {
  const base = new URL('../', import.meta.url);
  if (!document.querySelector('link[data-component-css="quiz"]')) {
    const link = document.createElement('link'); link.rel = 'stylesheet'; link.dataset.componentCss = 'quiz';
    link.href = new URL('components/quiz/quiz.css', base).href; document.head.append(link);
  }
  const roots = [...container.querySelectorAll('[data-component]')];
  const ready = Promise.all(roots.map(async (root) => {
    const { decorate } = await import('./lazy-b.js');
    decorate(root, label);
    root.setAttribute('data-component-status', 'ready');
    root.dispatchEvent(new CustomEvent('spike:ready', { bubbles: true, detail: { key: 'k', block: 'quiz' } }));
    return { name: 'quiz', key: 'k', status: 'ready' };
  }));
  return { ready, dispose() {} };
}`],
  [`/code/${CD}/scripts/chunk-a.js`]: ['text/javascript', `export const label = 'mounted';`],
  [`/code/${CD}/scripts/lazy-b.js`]: ['text/javascript', `export function decorate(root, label) { const b = document.createElement('button'); b.textContent = label; b.className = 'quiz-btn'; root.append(b); }`],
  [`/code/${CD}/components/quiz/quiz.css`]: ['text/css', `@font-face { font-family: Spike; src: url(../../styles/spike.woff2) format('woff2'); }
.quiz-btn { font-family: Spike, sans-serif; background-image: url(../../styles/bg.png); }`],
  [`/code/${CD}/styles/spike.woff2`]: ['font/woff2', Buffer.from('wOF2fake')],
  [`/code/${CD}/styles/bg.png`]: ['image/png', png],
};
const body = (p) => `<h1>Lesson ${p}</h1><p>Text</p><div data-component="quiz"><p>Q?</p></div><p><a href="/lessons/b">next</a></p>`;
export function startStub(port = 3918) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (files[url.pathname]) { const [type, data] = files[url.pathname]; res.writeHead(200, { 'content-type': type }); return res.end(data); }
    const m = /^(\/lessons\/[a-z]+)\.plain\.html$/.exec(url.pathname);
    if (m) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-code-release': CD, 'x-html-contract': '2', etag: `"p2-${m[1]}"` }); return res.end(body(m[1])); }
    res.writeHead(404); res.end();
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}
if (import.meta.url === `file://${process.argv[1]}`) startStub().then(() => console.log('stub on 3918'));
