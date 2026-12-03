// Spike check: next start with CSP enforced; counts securitypolicyviolation events through mount, client navigation, preview.
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { startStub } from './stub-origin.mjs';
const mode = process.argv[2] ?? 'A';
const stub = await startStub();
const server = spawn('node_modules/.bin/next', ['start', '-p', '3917'], { env: { ...process.env, CSP_MODE: mode, NEXT_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d));
for (let i = 0; i < 100; i++) { try { await fetch('http://127.0.0.1:3917/'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
const browser = await chromium.launch({ channel: process.env.CH ?? 'chrome', headless: true });
const page = await browser.newPage();
const violations = []; const failed = []; const errors = [];
await page.exposeFunction('__v', (v) => violations.push(v));
await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.__v(`${e.violatedDirective} ${e.blockedURI} ${e.sample ?? ''}`.slice(0, 200))));
page.on('requestfailed', (r) => failed.push(r.url()));
page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text() + ' @ ' + (m.location()?.url ?? '')); });
const code = new Set(); page.on('response', (r) => { if (r.url().includes('/foliwake-code/')) code.add(`${r.status()} ${new URL(r.url()).pathname.replace(/cd_[0-9a-f]+/, 'cd_…')}`); });
const steps = [];
async function mounted(label) {
  await page.waitForSelector('[data-foliwake-body] [data-component-status="ready"] .quiz-btn', { timeout: 10000 }).then(() => steps.push(`${label}: mounted`), () => steps.push(`${label}: NOT mounted`));
  const font = await page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].map((f) => `${f.family}:${f.status}`).join(','); });
  const bg = await page.evaluate(() => { const b = document.querySelector('.quiz-btn'); return b ? getComputedStyle(b).backgroundImage : 'none'; });
  steps.push(`${label}: fonts=${font} bg=${bg.includes('bg.png')}`);
}
const res = await page.goto('http://127.0.0.1:3917/lessons/a'); steps.push(`csp header: ${res.headers()['content-security-policy']?.slice(0, 60)}…`);
await mounted('direct /lessons/a');
const readAt1 = await page.textContent('#read-at');
await page.click('#nav-b'); await page.waitForURL('**/lessons/b'); await mounted('client nav -> b');
await page.click('#nav-a'); await page.waitForURL('**/lessons/a'); await mounted('client nav -> a');
await page.goto('http://127.0.0.1:3917/lessons/a'); const readAt2 = await page.textContent('#read-at');
steps.push(`'use cache' in package: readAt ${readAt1 === readAt2 ? 'equal (cache hit)' : `differs ${readAt1} ${readAt2}`}`);
await page.goto('http://127.0.0.1:3917/'); await page.click('#to-preview'); await page.waitForURL('**/preview/**'); await mounted('home -> preview (client nav)');
await page.goto('http://127.0.0.1:3917/preview/lessons/b'); await mounted('direct preview');
await page.goto('http://127.0.0.1:3917/'); await page.click('#to-a'); await page.waitForURL('**/lessons/a'); await mounted('home(A policy) -> lesson (client nav)');
await browser.close(); server.kill(); stub.close();
console.log(JSON.stringify({ mode, steps, violations, reports: (log.match(/CSP-REPORT/g) ?? []).length, failed, errors, code: [...code] }, null, 2));
