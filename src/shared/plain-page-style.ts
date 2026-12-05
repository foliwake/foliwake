// The look of the engine's own HTML pages (sign-in, device approval): the dashboard's proof-room tokens
// (admin-ui/DESIGN.md) as one inline stylesheet, light and dark by the system's setting. The faces are the
// dashboard's own (Newsreader for the title, Schibsted Grotesk for the rest), served by the engine
// (./page-assets.ts); until they arrive, or without them, the platform's serif and sans stand in.
import { pageFonts } from './page-assets.js';

const TOKENS = `
:root{--paper:#f2f3ef;--sheet:#fcfcfa;--ink:#17201b;--quiet:#4d5651;--rule:#d9dcd5;--input:#b9bfb7;
--leaf:#0b603c;--leaf-deep:#084a2e;--on-leaf:#f7f8f4;--wash:#e2ece4;--done:#1a6b3a;
--amber:#875008;--amber-wash:#f5ead6;--crimson:#a4202e;--crimson-wash:#f7e4e5;
--sans:'Schibsted Grotesk',system-ui,-apple-system,'Segoe UI',sans-serif;--serif:'Newsreader',Georgia,serif;
--mono:ui-monospace,SFMono-Regular,Menlo,monospace;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--paper:#101312;--sheet:#161a18;--ink:#ebe8df;--quiet:#a9b0ab;
--rule:#2a302c;--input:#3d4540;--leaf:#8fd6a9;--leaf-deep:#a9e2bd;--on-leaf:#0c1a12;--wash:#1c2b22;--done:#7fd39a;
--amber:#e7b05b;--amber-wash:#2e2412;--crimson:#f2848c;--crimson-wash:#391b1f}}`;

const BASE = `
*{box-sizing:border-box}
html{accent-color:var(--leaf);caret-color:var(--leaf)}
::selection{background:var(--leaf);color:var(--on-leaf)}
body{margin:0;min-height:100vh;background:var(--paper);color:var(--ink);font:400 15px/1.55 var(--sans);
-webkit-font-smoothing:antialiased}
:focus-visible{outline:3px solid var(--leaf);outline-offset:2px;border-radius:4px}
p,h1{margin:0}
a{color:var(--leaf);text-underline-offset:.2em}
strong{font-weight:600}`;

/** One calm sheet with two quiet crop marks at opposite corners. */
const SHEET = `
main{position:relative;width:min(26rem,calc(100vw - 2rem));margin:clamp(2.5rem,14vh,8rem) auto 3rem;
padding:2rem 2rem 1.75rem;background:var(--sheet);border:1px solid var(--rule);border-radius:10px;
display:grid;gap:1.25rem}
main::before,main::after{content:'';position:absolute;width:14px;height:14px;pointer-events:none;
border-color:var(--input);border-style:solid}
main::before{left:-19px;top:-19px;border-width:0 1.5px 1.5px 0}
main::after{right:-19px;bottom:-19px;border-width:1.5px 0 0 1.5px}
.brand{display:flex;align-items:center;gap:.5rem;font-weight:650;color:var(--leaf);letter-spacing:-.005em}
.brand img{display:block;width:22px;height:31px}
h1{font:450 1.875rem/1.15 var(--serif);letter-spacing:-.015em;text-wrap:balance;font-variation-settings:'opsz' 48}
.hint{color:var(--quiet);font-size:.875rem}
.mark{width:2.5rem;height:2.5rem;color:var(--leaf)}
.mark.done{color:var(--done)}`;

const FORMS = `
form{display:grid;gap:1rem}
label{font-weight:550}
.field{display:grid;gap:.375rem}
input{font:inherit;width:100%;height:2.875rem;padding:0 .875rem;color:inherit;background:var(--sheet);
border:1px solid var(--input);border-radius:4px}
input:focus-visible{outline-offset:1px;border-color:var(--leaf)}
input.code{height:3.5rem;font:600 1.5rem/1 var(--mono);letter-spacing:.2em;text-transform:uppercase;text-align:center}
button{font:600 .9375rem/1.2 var(--sans);min-height:2.875rem;padding:0 1.25rem;border-radius:4px;cursor:pointer;
color:var(--on-leaf);background:var(--leaf);border:1px solid var(--leaf);width:100%}
button:hover{background:var(--leaf-deep);border-color:var(--leaf-deep)}
button.secondary{color:var(--ink);background:var(--sheet);border-color:var(--input)}
button.secondary:hover{background:var(--wash);border-color:var(--leaf)}
.actions{display:grid;grid-template-columns:1fr auto;gap:.75rem}
details{border-top:1px solid var(--rule);padding-top:.875rem}
summary{cursor:pointer;color:var(--quiet);font-weight:500;list-style:none;display:inline-flex;align-items:center;
gap:.5rem;min-height:24px}
summary::-webkit-details-marker{display:none}
summary::before{content:'';width:.4rem;height:.4rem;border-right:1.5px solid currentColor;
border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform 150ms ease-out;
margin:0 .1rem .1rem}
details[open] summary::before{transform:rotate(45deg)}
details p{margin-top:.625rem;color:var(--quiet);font-size:.875rem}
code{font:500 .8125rem var(--mono);white-space:nowrap;background:var(--wash);padding:.1rem .375rem;border-radius:4px;
color:var(--ink)}`;

/** The approval: the code in a ruled slip, the facts, one caution. */
const APPROVAL = `
.codebox{display:grid;justify-items:center;gap:.25rem;padding:1rem;border:1px dashed var(--input);border-radius:6px;
background:color-mix(in srgb,var(--paper) 60%,var(--sheet))}
.codebox span{font-size:.8125rem;color:var(--quiet)}
.codebox strong{font:650 1.875rem/1.1 var(--mono);letter-spacing:.18em}
.facts{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.375rem 1rem;margin:0;font-size:.875rem}
.facts dt{color:var(--quiet)}
.facts dd{margin:0;overflow-wrap:anywhere}
.facts .rep{color:var(--quiet);font-size:.8125rem}
.caution{display:flex;gap:.625rem;align-items:flex-start;padding:.625rem .75rem;border-radius:6px;
background:var(--amber-wash);color:var(--ink);font-size:.875rem}
.caution svg{flex:none;width:1.125rem;height:1.125rem;color:var(--amber);margin-top:.1rem}
.error{color:var(--crimson);background:var(--crimson-wash);padding:.5rem .75rem;border-radius:4px}`;

const NARROW = `
@media (max-width:30rem){main{margin:1.25rem auto 2rem;padding:1.5rem 1.25rem;width:calc(100vw - 2rem)}
main::before,main::after{display:none}.actions{grid-template-columns:1fr}h1{font-size:1.625rem}}`;

const fontFace = ({ family, weights, path }: { family: string; weights: string; path: string }): string =>
  `@font-face{font-family:'${family}';src:url('${path}') format('woff2');font-weight:${weights};` +
  'font-style:normal;font-display:swap}';

let style: string | undefined;

/** The <style> element of a plain engine page. */
export function plainPageStyle(): string {
  if (style === undefined) {
    const faces = pageFonts().map(fontFace).join('\n');
    style = `<style>${faces}${TOKENS}${BASE}${SHEET}${FORMS}${APPROVAL}${NARROW}</style>`;
  }
  return style;
}
