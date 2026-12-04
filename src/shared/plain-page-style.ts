// The look of the engine's own HTML pages (sign-in, device approval): the dashboard's proof-room tokens
// (admin-ui/DESIGN.md) as one inline stylesheet, light and dark. Those pages load nothing else (their
// policy is `default-src 'none'`, inline styles and data: images only), so the faces fall back to the
// platform's: a serif for the title, the system sans for the rest.
import { FAVICON_DATA_URI } from './favicon.js';

const TOKENS = `
:root{--paper:#f2f3ef;--sheet:#fcfcfa;--ink:#17201b;--quiet:#4d5651;--rule:#d9dcd5;--input:#b9bfb7;
--leaf:#0b603c;--on-leaf:#f7f8f4;--wash:#e2ece4;--crimson:#a4202e;--crimson-wash:#f7e4e5;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--paper:#101312;--sheet:#161a18;--ink:#ebe8df;--quiet:#a9b0ab;
--rule:#2a302c;--input:#3d4540;--leaf:#8fd6a9;--on-leaf:#0c1a12;--wash:#1c2b22;--crimson:#f2848c;--crimson-wash:#391b1f}}`;

const LAYOUT = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:start center;padding:3rem 1rem;
font:15px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif;color:var(--ink);background:var(--paper)}
main{width:100%;max-width:30rem;background:var(--sheet);border:1px solid var(--rule);border-radius:10px;padding:2rem}
.brand{display:flex;align-items:center;gap:.5rem;margin:0 0 1.5rem;font-weight:600;color:var(--leaf)}
.brand img{width:28px;height:28px}
h1{font:450 1.75rem/1.15 Georgia,'Times New Roman',serif;letter-spacing:-.01em;margin:0 0 1rem;text-wrap:balance}
p{margin:0 0 1rem}strong{font-weight:600}
code{font:600 1.25rem/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;background:var(--wash);
padding:.25rem .5rem;border-radius:4px}
label{display:block;margin:0 0 .375rem;font-weight:500}
input{font:inherit;width:100%;height:2.75rem;padding:0 .75rem;color:inherit;background:var(--sheet);
border:1px solid var(--input);border-radius:4px}
input:focus-visible,button:focus-visible{outline:3px solid color-mix(in srgb,var(--leaf) 45%,transparent);outline-offset:1px}
button{font:inherit;font-weight:500;min-height:2.75rem;padding:0 1.25rem;border-radius:4px;cursor:pointer;
color:var(--on-leaf);background:var(--leaf);border:1px solid var(--leaf)}
button:hover{filter:brightness(1.08)}
button.secondary{color:var(--ink);background:var(--sheet);border-color:var(--input)}
form{margin:1rem 0 0}.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1.5rem}.actions form{margin:0}
.note{color:var(--quiet);font-size:.875rem}
.error{color:var(--crimson);background:var(--crimson-wash);padding:.5rem .75rem;border-radius:4px}
::selection{background:var(--leaf);color:var(--on-leaf)}
@media (max-width:30rem){body{padding:1rem .75rem}main{padding:1.25rem}}`;

/** The <style> element of a plain engine page. */
export const PLAIN_PAGE_STYLE = `<style>${TOKENS}${LAYOUT}</style>`;

/** The plant mark and the name above a plain page's title. */
export const PLAIN_PAGE_BRAND = `<p class="brand"><img src="${FAVICON_DATA_URI}" alt="">Foliwake</p>`;
