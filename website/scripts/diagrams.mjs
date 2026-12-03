#!/usr/bin/env node
// Writes the diagrams of the engine documentation site, website/public/diagrams/<name>[-phone][-dark].svg:
// a wide and a phone layout of each diagram, each in a light and a dark version.
// The page shows the one that fits the screen and the theme (.vitepress/theme/Diagram.vue).
//
// Mirrors the layout script of the SDK docs (foliwake-js docs/scripts/diagrams.mjs); the drawing kit
// (colours, icons, cards, arrows) is diagram-kit.mjs, a copy of the SDK docs' kit.
// Edit the layouts here, run `pnpm --dir website diagrams`, and commit the written files with this script.
//
// Colours by role, as on the SDK docs: teal is your side (your sources, apps, browsers, servers),
// violet is Foliwake (server, origin, releases), amber is people and what is live.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  THEMES, TYPE, arrow, card, defs, footnote, group, heading, label, svg,
} from './diagram-kit.mjs';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'diagrams');

const muted = (t) => ({ t, muted: true });

// ---------- a phone column ----------

/**
 * Cards one under another, 320px wide, joined by arrows; `pair` puts two cards side by side.
 * Each item: `{ spec, h, label }` or `{ pair: [specA, specB], h, label }`; `label` sits on the arrow above it.
 */
function column(t, type, items, top, { layout = 'row', gap = 40 } = {}) {
  const out = [];
  let y = top;
  let above = null;
  for (const item of items) {
    const xs = item.pair ? [96, 264] : [180];
    if (above) {
      // Between a pair and a single card, one arrow per card of the pair.
      const xsOfArrows = above.length > xs.length ? above : xs;
      xsOfArrows.forEach((x) => out.push(arrow(t, [[x, y - gap], [x, y]])));
      if (item.label) out.push(label(t, type, item.labelX || 180, y - gap / 2, item.label, item.labelOpts));
    }
    if (item.pair) {
      item.pair.forEach((spec, i) => {
        out.push(card(t, type, { layout: 'stack', ...spec, x: 20 + i * 168, y, w: 152, h: item.h }));
      });
    } else {
      out.push(card(t, type, { layout, ...item.spec, x: 20, y, w: 320, h: item.h }));
    }
    above = xs;
    y += item.h + gap;
  }
  return { body: out.join('\n'), bottom: y - gap };
}

// ---------- 1. Sources and code in, releases out (publishing) ----------

const PUB = {
  title: 'From your sources to readers',
  desc: 'Content sources (local Markdown, Git on GitHub or GitLab, Google Drive Markdown, Google Docs, Drupal; '
    + 'several per site) and the site\'s blocks, styles and templates in Git go into the Foliwake server. It syncs '
    + 'the sources, prepares a preview, publishes the pages you select and releases new code. It writes the '
    + 'published versions of the site and code, and the pictures, into your S3 or R2 bucket. The delivery service, '
    + 'in Docker or as a Cloudflare Worker, reads only that bucket. A CDN or cache (Cloudflare, Varnish or your '
    + 'CDN), cleared for the changed pages after each publication, serves browsers and your app, which shows the '
    + 'pages inside its own interface.',
};

const PUB_CARDS = {
  sources: {
    icon: 'document', tone: 'teal', title: 'Content sources',
    lines: ['Local Markdown', 'Git (GitHub, GitLab)', 'Google Drive Markdown', 'Google Docs, Drupal',
      muted('several per site')],
  },
  code: {
    icon: 'commit', tone: 'teal', title: 'Frontend code',
    lines: ['blocks, styles and', 'templates (Git)'],
  },
  foliwake: {
    icon: 'cloud', tone: 'violet', accent: true, title: 'Foliwake server',
    lines: ['syncs the sources,', 'prepares a preview,', 'publishes what you select,', 'releases new code'],
  },
  storage: {
    icon: 'database', tone: 'violet', title: 'Your bucket',
    lines: ['S3 or R2:', 'published versions', 'of the site and code,', 'pictures'],
  },
  delivery: {
    icon: 'server', tone: 'violet', title: 'Delivery service', lines: ['Docker (Node.js)', 'or Cloudflare Worker'],
  },
  cache: { icon: 'globe', tone: 'slate', title: 'CDN or cache', lines: ['Cloudflare, Varnish', 'or your CDN'] },
  browsers: { icon: 'browser', tone: 'teal', title: 'Browsers', lines: ['whole pages'] },
  app: {
    icon: 'code', tone: 'teal', title: 'Your app',
    lines: ['shows the pages inside', 'its own interface', '(React, Next.js…)'],
  },
};

const PUB_NOTE = 'Readers never reach your sources, Git or the Foliwake server.';

function publishingWide(t) {
  const type = TYPE.desktop;
  const c = PUB_CARDS;
  const size = { width: 760, height: 680 };
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, PUB.title, ['Foliwake publishes into your bucket; delivery reads only from there.']),
    arrow(t, [[240, 196], [288, 196]]),
    arrow(t, [[240, 352], [288, 352]]),
    arrow(t, [[488, 256], [536, 256]]),
    arrow(t, [[632, 400], [632, 448]]),
    arrow(t, [[536, 512], [488, 512]]),
    arrow(t, [[388, 400], [388, 448]]),
    arrow(t, [[288, 468], [240, 468]]),
    arrow(t, [[288, 556], [240, 556]]),
    card(t, type, { ...c.sources, x: 32, y: 112, w: 208, h: 168 }),
    card(t, type, { ...c.code, x: 32, y: 296, w: 208, h: 104 }),
    card(t, type, { ...c.foliwake, layout: 'stack', x: 288, y: 112, w: 200, h: 288 }),
    card(t, type, { ...c.storage, layout: 'stack', x: 536, y: 112, w: 192, h: 288 }),
    card(t, type, { ...c.delivery, layout: 'stack', x: 536, y: 448, w: 192, h: 128 }),
    card(t, type, { ...c.cache, layout: 'stack', x: 288, y: 448, w: 200, h: 128 }),
    card(t, type, { ...c.browsers, layout: 'row', x: 32, y: 440, w: 208, h: 56 }),
    card(t, type, { ...c.app, x: 32, y: 504, w: 208, h: 112 }),
    label(t, type, 512, 230, 'publish', { tone: 'amber' }),
    label(t, type, 632, 424, 'read'),
    label(t, type, 388, 424, 'clears changed pages', { tone: 'amber' }),
    footnote(t, type, 380, 652, [PUB_NOTE]),
  ];
  return svg({ ...size, ...PUB }, body.join('\n'));
}

function publishingPhone(t) {
  const type = TYPE.phone;
  const c = PUB_CARDS;
  const items = [
    { pair: [{ ...c.sources, lines: ['Markdown, Git,', 'Google Drive,', 'Google Docs,', 'Drupal'] },
      { ...c.code, lines: ['blocks, styles,', 'templates (Git)'] }], h: 176 },
    { spec: { ...c.foliwake, layout: 'header',
      lines: ['syncs, previews, publishes what', 'you select, releases new code'] }, h: 104 },
    { spec: { ...c.storage, layout: 'header',
      lines: ['S3 or R2: published versions of', 'the site and code, pictures'] },
      h: 104, label: 'publish', labelOpts: { tone: 'amber' } },
    { spec: c.delivery, h: 80, label: 'read' },
    { spec: { ...c.cache, lines: ['Cloudflare, Varnish or your CDN'] }, h: 72 },
    { pair: [c.browsers,
      { ...c.app, lines: ['shows the pages', 'inside its own', 'interface (React,', 'Next.js…)'] }],
      h: 168 },
  ];
  const flow = column(t, type, items, 144);
  const height = flow.bottom + 112;
  // Clearing the cache goes from the server (y 360–464) down the right edge into the cache (y 768–840).
  const body = [
    defs(t, 360, height),
    heading(t, type, 20, 40, PUB.title, ['Foliwake publishes into your bucket;', 'delivery reads only from there.']),
    arrow(t, [[340, 412], [350, 412], [350, 804], [340, 804]]),
    flow.body,
    label(t, type, 290, 628, 'clears pages', { tone: 'amber' }),
    footnote(t, type, 180, flow.bottom + 48, ['Readers never reach your sources,', 'Git or the Foliwake server.']),
  ];
  return svg({ width: 360, height, ...PUB }, body.join('\n'));
}

// ---------- 2. What serves a request (delivery) ----------

const DEL = {
  title: 'What serves a request',
  desc: 'A browser or your app asks the CDN or cache (Cloudflare, Varnish or your CDN). On a miss it asks the '
    + 'delivery service, in Docker or as a Cloudflare Worker, which reads one published version from your bucket: '
    + 'it looks up which version is live and puts the stored page into the site\'s frame with that version\'s '
    + 'code. The live site serves whole pages for browsers, pages for your app to show in its own interface, code '
    + '(scripts and styles) and pictures. After a publication the Foliwake server clears the changed pages from '
    + 'the cache; code and pictures never change. Sources, Git and the Foliwake server are not on this path.',
};

const DEL_CARDS = {
  reader: { icon: 'browser', tone: 'teal', title: 'Reader', lines: ['a browser, or', 'your app'] },
  cache: { icon: 'globe', tone: 'slate', title: 'CDN or cache', lines: ['Cloudflare, Varnish', 'or your CDN'] },
  delivery: {
    icon: 'server', tone: 'violet', accent: true, title: 'Delivery service',
    lines: ['Docker, or a', 'Cloudflare Worker'],
  },
  storage: { icon: 'database', tone: 'violet', title: 'Your bucket', lines: ['S3 or R2,', 'read only'] },
  oneRelease: {
    icon: 'layout', tone: 'violet', title: 'One request, one published version',
    lines: ['looks up which version is live, puts', 'the stored page into the site\'s frame',
      'with that version\'s code'],
  },
  hit: {
    icon: 'refresh', tone: 'amber', title: 'Fresh after a publication',
    lines: ['the Foliwake server clears the', 'changed pages from the cache;', 'code and pictures never change'],
  },
};

const ROUTES = [
  { icon: 'document', title: 'Whole page', lines: ['what a browser opens'] },
  { icon: 'code', title: 'For your app', lines: ['in its own interface'] },
  { icon: 'package', title: 'Code', lines: ['scripts and styles'] },
  { icon: 'image', title: 'Pictures', lines: ['used by the pages'] },
];
const ROUTES_GROUP = { label: 'What the live site serves', iconName: 'live', tone: 'violet' };
const DEL_NOTE = 'Sources, Git and the Foliwake server are not on this path.';

function deliveryWide(t) {
  const type = TYPE.desktop;
  const c = DEL_CARDS;
  const size = { width: 760, height: 608 };
  const top = (spec, x) => card(t, type, { ...spec, layout: 'stack', x, y: 112, w: 152, h: 136 });
  const route = (spec, i) => card(t, type, { ...spec, layout: 'top', tone: 'violet', x: 32 + i * 176, y: 440,
    w: 168, h: 96 });
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, DEL.title, ['Arrows are requests; each layer answers from what it already has.']),
    group(t, type, { x: 16, y: 392, w: 728, h: 160, ...ROUTES_GROUP }),
    arrow(t, [[180, 180], [212, 180]]),
    arrow(t, [[364, 180], [396, 180]]),
    arrow(t, [[548, 180], [580, 180]]),
    arrow(t, [[472, 248], [472, 272]]),
    top(c.reader, 28),
    top(c.cache, 212),
    top(c.delivery, 396),
    top(c.storage, 580),
    card(t, type, { ...c.oneRelease, x: 396, y: 272, w: 336, h: 104 }),
    card(t, type, { ...c.hit, x: 28, y: 272, w: 336, h: 104 }),
    label(t, type, 380, 154, 'on a miss'),
    label(t, type, 564, 154, 'read'),
    ...ROUTES.map(route),
    footnote(t, type, 380, 584, [DEL_NOTE]),
  ];
  return svg({ ...size, ...DEL }, body.join('\n'));
}

function deliveryPhone(t) {
  const type = TYPE.phone;
  const c = DEL_CARDS;
  const flow = column(t, type, [
    { spec: c.reader, h: 72 },
    { spec: c.cache, h: 72, label: 'request' },
    { spec: c.delivery, h: 72, label: 'on a miss' },
    { spec: c.storage, h: 72, label: 'read' },
  ], 128);
  const y = flow.bottom + 24;
  const routeY = y + 128 + 72;
  const route = (spec, i) => card(t, type, { ...spec, layout: 'top', tone: 'violet',
    x: 28 + (i % 2) * 156, y: routeY + Math.floor(i / 2) * 104, w: 148, h: 96 });
  const routes = [{ ...ROUTES[0], lines: ['what a browser', 'opens'] },
    { ...ROUTES[1], lines: ['inside its own', 'interface'] },
    { ...ROUTES[2], lines: ['scripts, styles'] }, { ...ROUTES[3], lines: ['in the pages'] }];
  const height = routeY + 208 + 24 + 88;
  const body = [
    defs(t, 360, height),
    heading(t, type, 20, 40, DEL.title, ['Arrows are requests; each layer answers', 'from what it already has.']),
    flow.body,
    card(t, type, { ...c.oneRelease, title: 'One request, one version', x: 20, y, w: 320, h: 128, lines: [
      'looks up which version is live, puts', 'the stored page into the site\'s', 'frame with that version\'s code',
    ] }),
    group(t, type, { x: 12, y: routeY - 48, w: 336, h: 280, ...ROUTES_GROUP }),
    ...routes.map(route),
    footnote(t, type, 180, height - 52, ['Sources, Git and the Foliwake server', 'are not on this path.']),
  ];
  return svg({ width: 360, height, ...DEL }, body.join('\n'));
}

// ---------- 3. Content and code go live through releases (releases) ----------

const REL = {
  title: 'Two ways to change live',
  desc: 'Content: edit in any source, sync and review the preview, select the pages that are ready and publish '
    + 'them; the rest stay drafts and the live code is kept. Code: push to main, Foliwake saves the code as a fixed '
    + 'version and rebuilds every page in the preview with it; the release, automatic when the checks pass or by '
    + 'hand, makes code and pages live together. Roll back one step returns to the version before. A pushed branch '
    + 'gets its own preview address with that code and the preview content, and never goes live.',
};

const REL_CARDS = {
  edit: { icon: 'pen', tone: 'amber', title: 'Edit', lines: ['in any source'] },
  preview: { icon: 'browser', tone: 'slate', title: 'Preview', lines: ['sync, then review'] },
  select: { icon: 'shieldCheck', tone: 'slate', title: 'Select pages', lines: ['the rest stay', 'drafts'] },
  push: { icon: 'merge', tone: 'teal', title: 'Push to main', lines: ['or merge a PR'] },
  codeRelease: {
    icon: 'package', tone: 'violet', accent: true, title: 'Code release', lines: ['a fixed version', 'of the code'],
  },
  rebuilt: { icon: 'refresh', tone: 'slate', title: 'Preview rebuilt', lines: ['every page on', 'the new code'] },
  live: {
    icon: 'live', tone: 'amber', accent: true, title: 'Live',
    lines: ['pages and code', 'published together', muted('never mixed code')],
  },
  rollback: { icon: 'undo', tone: 'slate', title: 'Roll back', lines: ['one step: the', 'version before'] },
  branch: {
    icon: 'branch', tone: 'teal', title: 'Branch preview',
    lines: ['push a branch: its own preview address', 'with that code and the preview content; never goes live'],
  },
};

function releasesWide(t) {
  const type = TYPE.desktop;
  const c = REL_CARDS;
  const size = { width: 760, height: 656 };
  const step = (spec, x, y) => card(t, type, { ...spec, layout: 'stack', x, y, w: 144, h: 108 });
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, REL.title, ['Pages are published; code is released with every page rebuilt.']),
    group(t, type, { x: 16, y: 96, w: 512, h: 168, label: 'Content', iconName: 'document', tone: 'amber' }),
    group(t, type, { x: 16, y: 280, w: 512, h: 168, label: 'Code', iconName: 'code', tone: 'violet' }),
    arrow(t, [[176, 198], [200, 198]]),
    arrow(t, [[344, 198], [368, 198]]),
    arrow(t, [[176, 382], [200, 382]]),
    arrow(t, [[344, 382], [368, 382]]),
    arrow(t, [[512, 198], [576, 198]]),
    arrow(t, [[512, 382], [576, 382]]),
    arrow(t, [[652, 448], [652, 488]]),
    step(c.edit, 32, 144),
    step(c.preview, 200, 144),
    step(c.select, 368, 144),
    step(c.push, 32, 328),
    step(c.codeRelease, 200, 328),
    step(c.rebuilt, 368, 328),
    card(t, type, { ...c.live, layout: 'stack', x: 576, y: 144, w: 152, h: 304 }),
    card(t, type, { ...c.rollback, layout: 'stack', x: 576, y: 488, w: 152, h: 104 }),
    card(t, type, { ...c.branch, x: 32, y: 488, w: 496, h: 104 }),
    label(t, type, 544, 172, 'publish', { tone: 'amber' }),
    label(t, type, 544, 356, 'release', { tone: 'amber' }),
    footnote(t, type, 380, 632, ['Auto releases when the checks pass; manual waits for you to press Release.'],
      'shieldCheck'),
  ];
  return svg({ ...size, ...REL }, body.join('\n'));
}

function releasesPhone(t) {
  const type = TYPE.phone;
  const c = REL_CARDS;
  const row = (spec, y) => card(t, type, { ...spec, layout: 'row', x: 40, y, w: 296, h: 64 });
  const body = [];
  const steps = (specs, y0) => specs.forEach((spec, i) => {
    body.push(row(spec, y0 + i * 88));
    if (i) body.push(arrow(t, [[188, y0 + i * 88 - 24], [188, y0 + i * 88]]));
  });
  body.push(group(t, type, { x: 12, y: 120, w: 336, h: 304, label: 'Content', iconName: 'document',
    tone: 'amber' }));
  steps([c.edit, c.preview, { ...c.select, lines: ['the rest stay drafts'] }], 168);
  body.push(group(t, type, { x: 12, y: 472, w: 336, h: 304, label: 'Code', iconName: 'code', tone: 'violet' }));
  steps([c.push, { ...c.codeRelease, lines: ['a fixed version of the code'] },
    { ...c.rebuilt, lines: ['every page on the new code'] }], 520);
  body.push(
    arrow(t, [[40, 376], [24, 376], [24, 832], [100, 832], [100, 856]]),
    arrow(t, [[188, 760], [188, 856]]),
    label(t, type, 72, 448, 'publish', { tone: 'amber' }),
    label(t, type, 264, 808, ['release:', 'auto or by hand'], { tone: 'amber' }),
    card(t, type, { ...c.live, layout: 'header', x: 20, y: 856, w: 320, h: 112,
      lines: ['pages and code published', 'together, never mixed code'] }),
    arrow(t, [[180, 968], [180, 1000]]),
    card(t, type, { ...c.rollback, layout: 'row', x: 20, y: 1000, w: 320, h: 64,
      lines: ['one step: the version before'] }),
    card(t, type, { ...c.branch, x: 20, y: 1088, w: 320, h: 128,
      lines: ['push a branch: its own preview', 'address with that code and the',
        'preview content; never goes live'] }),
  );
  const height = 1304;
  return svg({ width: 360, height, ...REL }, [
    defs(t, 360, height),
    heading(t, type, 20, 40, REL.title, ['Pages are published; code is released', 'with every page rebuilt.']),
    ...body,
    footnote(t, type, 180, 1256, ['Auto releases when the checks pass;', 'manual waits for Release.'],
      'shieldCheck'),
  ].join('\n'));
}

// ---------- 4. Preview first, publish what is ready (preview-publish-flow) ----------

const PP = {
  title: 'Preview first, publish what is ready',
  desc: 'Example with two edited articles. 1: Article A and Article B are edited in the source. 2: sync and '
    + 'preview show both changes in the preview; live is unchanged. 3: review and select only A; B stays a draft. '
    + '4: publish A, the version you reviewed; it is refused if the preview, the source or live changed since the '
    + 'review. 5: the new live version holds A\'s new text, B as it was and the same code. 6: A is cleared from the '
    + 'cache and visitors see the new A.',
};

const PP_CARDS = [
  { icon: 'pen', tone: 'amber', title: 'Edit', lines: ['Article A and Article B', 'in the source'] },
  { icon: 'browser', title: 'Sync and preview', lines: ['both changes appear', 'in the preview'] },
  { icon: 'shieldCheck', title: 'Review, select A', lines: ['B stays a draft;', 'live unchanged so far'] },
  {
    icon: 'rocket', tone: 'violet', accent: true, title: 'Publish A',
    lines: ['the version you reviewed;', 'refused if anything changed'],
  },
  {
    icon: 'live', tone: 'amber', accent: true, title: 'New live version',
    lines: ['A: new text', 'B unchanged, same code'],
  },
  { icon: 'refresh', title: 'Cache refreshed', lines: ['A cleared from the cache;', 'visitors see the new A'] },
];

function previewWide(t) {
  const type = TYPE.desktop;
  const size = { width: 760, height: 488 };
  const xs = [32, 276, 520, 520, 276, 32];
  const step = (spec, i) => card(t, type, { ...spec, layout: 'top', tag: `STEP ${i + 1}`,
    x: xs[i], y: i < 3 ? 112 : 296, w: 208, h: 136 });
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, PP.title, ['Example: two edited articles, one of them selected for publication.']),
    arrow(t, [[240, 180], [276, 180]]),
    arrow(t, [[484, 180], [520, 180]]),
    arrow(t, [[624, 248], [624, 296]]),
    arrow(t, [[520, 364], [484, 364]]),
    arrow(t, [[276, 364], [240, 364]]),
    ...PP_CARDS.map(step),
    footnote(t, type, 380, 464, ['The preview is private. Live does not change before step 4.'],
      'shieldCheck'),
  ];
  return svg({ ...size, ...PP }, body.join('\n'));
}

function previewPhone(t) {
  const type = TYPE.phone;
  const items = PP_CARDS.map((spec, i) => ({ spec: { ...spec, layout: 'top', tag: `STEP ${i + 1}` }, h: 112 }));
  const flow = column(t, type, items, 128, { gap: 32 });
  const height = flow.bottom + 96;
  return svg({ width: 360, height, ...PP }, [
    defs(t, 360, height),
    heading(t, type, 20, 40, PP.title, ['Two edited articles, one of them', 'selected for publication.']),
    flow.body,
    footnote(t, type, 180, flow.bottom + 44,
      ['The preview is private.', 'Live does not change before step 4.'],
      'shieldCheck'),
  ].join('\n'));
}

// ---------- 5. Published is not yet fresh everywhere (publication-cache-flow) ----------

const PC = {
  title: 'Published is not yet fresh everywhere',
  desc: 'One changed page. Before: version 1 is live and the cache holds it. Publishing saves version 2, then makes '
    + 'it live. For a while the delivery service answers version 2 while the cache may still show version 1. If '
    + 'clearing the cache succeeds, only the changed pages are cleared and the next request gets version 2. If it '
    + 'fails, version 2 stays live and the clearing is kept and tried again by recovery; a Cloudflare Worker cache '
    + 'is at most 5 minutes old anyway. Code and pictures never change, so they are never cleared.',
};

const PC_CARDS = {
  before: { icon: 'document', title: 'Before', lines: ['version 1 is live;', 'the cache holds it'] },
  commit: {
    icon: 'package', tone: 'violet', accent: true, title: 'Publish',
    lines: ['version 2 is saved,', 'then made live'],
  },
  window: {
    icon: 'live', tone: 'amber', accent: true, title: 'Two versions a while',
    lines: ['delivery service: version 2', 'cache: may still show 1'],
  },
  ok: {
    icon: 'shieldCheck', tone: 'teal', title: 'Cache cleared',
    lines: ['only the changed pages are cleared', '(Cloudflare, Varnish or your CDN);', 'the rest stay cached'],
  },
  fail: {
    icon: 'refresh', tone: 'amber', title: 'Clearing fails',
    lines: ['version 2 stays live; the clearing', 'is kept and tried again;', 'Cloudflare Worker: 5 minutes at most'],
  },
  fresh: {
    icon: 'globe', tone: 'slate', title: 'Fresh: the next request gets version 2',
    lines: ['and the cache keeps it for everyone after'],
  },
};

function cacheWide(t) {
  const type = TYPE.desktop;
  const c = PC_CARDS;
  const size = { width: 760, height: 656 };
  const top = (spec, x) => card(t, type, { ...spec, layout: 'top', x, y: 112, w: 208, h: 128 });
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, PC.title, ['One changed page, from publication to a fresh cache.']),
    arrow(t, [[240, 176], [276, 176]]),
    arrow(t, [[484, 176], [520, 176]]),
    arrow(t, [[664, 240], [664, 304]]),
    arrow(t, [[576, 240], [576, 272], [200, 272], [200, 304]]),
    arrow(t, [[560, 440], [560, 512]]),
    arrow(t, [[200, 440], [200, 512]]),
    top(c.before, 32),
    top(c.commit, 276),
    top(c.window, 520),
    card(t, type, { ...c.fail, x: 32, y: 304, w: 336, h: 136 }),
    card(t, type, { ...c.ok, x: 392, y: 304, w: 336, h: 136 }),
    card(t, type, { ...c.fresh, x: 32, y: 512, w: 696, h: 80 }),
    label(t, type, 200, 476, 'tried again by recovery'),
    footnote(t, type, 380, 628, ['Code and pictures never change, so they are never cleared.'], 'package'),
  ];
  return svg({ ...size, ...PC }, body.join('\n'));
}

function cachePhone(t) {
  const type = TYPE.phone;
  const c = PC_CARDS;
  const flow = column(t, type, [
    { spec: c.before, h: 96 },
    { spec: c.commit, h: 96 },
    { spec: c.window, h: 96 },
  ], 128, { layout: 'header' });
  const y = flow.bottom + 40;
  const height = y + 352 + 104;
  return svg({ width: 360, height, ...PC }, [
    defs(t, 360, height),
    heading(t, type, 20, 40, PC.title.replace('yet ', ''), ['One changed page, from publication', 'to a fresh cache.']),
    flow.body,
    arrow(t, [[96, y - 40], [96, y]]),
    arrow(t, [[264, y - 40], [264, y]]),
    card(t, type, { ...c.fail, layout: 'stack', x: 20, y, w: 152, h: 216,
      lines: ['version 2 stays', 'live; clearing is', 'tried again;', 'Cloudflare Worker:', '5 minutes at most'] }),
    card(t, type, { ...c.ok, layout: 'stack', x: 188, y, w: 152, h: 216,
      lines: ['only the changed', 'pages; the rest', 'stay cached'] }),
    arrow(t, [[96, y + 216], [96, y + 272]]),
    arrow(t, [[264, y + 216], [264, y + 272]]),
    label(t, type, 96, y + 244, 'recovery'),
    card(t, type, { ...c.fresh, layout: 'header', title: 'Fresh', x: 20, y: y + 272, w: 320, h: 80,
      lines: ['the next request gets version 2'] }),
    footnote(t, type, 180, height - 56, ['Code and pictures never change,', 'so they are never cleared.'], 'package'),
  ].join('\n'));
}

// ---------- 6. Lost state does not lose cache work (state-recovery-flow) ----------

const SR = {
  title: 'Lost state does not lose cache work',
  desc: 'After Foliwake\'s state is lost or restored from an older backup: 1, recovery compares its records with '
    + 'the bucket and finds published versions it cannot explain; live stays as it is. 2, it records one refresh of '
    + 'every page, now and once more a little later. 3, with no cache configured the work stays pending: recovery '
    + 'reports it, and repeating it adds nothing. 4, with a cache configured, recovery sends both refreshes; a '
    + 'failure is kept for another attempt. 5, once done, nothing is pending and another recovery sends nothing. '
    + 'Starting over on purpose (Reset storage) is different: it archives the state.',
};

const SR_CARDS = [
  {
    icon: 'database', tone: 'violet', title: 'Recover',
    lines: ['compares its records with', 'the bucket: some published', 'versions are unexplained'],
  },
  { icon: 'document', title: 'Record one refresh', lines: ['of every page, now and', 'once more a little later'] },
  {
    icon: 'lock', tone: 'amber', title: 'No cache yet: keep it',
    lines: ['recovery reports the work', 'as pending; repeating it', 'adds nothing'],
  },
  {
    icon: 'globe', tone: 'teal', title: 'Cache configured: run recovery',
    lines: ['both refreshes go to the cache;', 'a failure is kept for', 'another attempt'],
  },
  {
    icon: 'shieldCheck', tone: 'amber', accent: true, title: 'Done',
    lines: ['nothing is pending;', 'another recovery sends nothing', 'for this work'],
  },
];

const SR_NOTE = 'Starting over on purpose (Reset storage) is different: it archives the state.';

function recoveryWide(t) {
  const type = TYPE.desktop;
  const size = { width: 760, height: 520 };
  const at = [[32, 112, 208], [276, 112, 208], [520, 112, 208], [392, 296, 336], [32, 296, 336]];
  const step = (spec, i) => card(t, type, { ...spec, layout: 'top', tag: `STEP ${i + 1}`,
    x: at[i][0], y: at[i][1], w: at[i][2], h: 144 });
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, SR.title, ['Recovery keeps the refresh work it cannot rule out.']),
    arrow(t, [[240, 184], [276, 184]]),
    arrow(t, [[484, 184], [520, 184]]),
    arrow(t, [[624, 256], [624, 296]]),
    arrow(t, [[392, 368], [368, 368]]),
    ...SR_CARDS.map(step),
    label(t, type, 624, 276, 'configure the cache', { tone: 'amber' }),
    footnote(t, type, 380, 488, [SR_NOTE], 'undo'),
  ];
  return svg({ ...size, ...SR }, body.join('\n'));
}

function recoveryPhone(t) {
  const type = TYPE.phone;
  const items = SR_CARDS.map((spec, i) => ({ spec: { ...spec, layout: 'top', tag: `STEP ${i + 1}` }, h: 128 }));
  items[1].spec.lines = ['of every page, now and once', 'more a little later'];
  items[2].spec.lines = ['recovery reports the work as', 'pending; repeating it adds nothing'];
  items[3].label = 'configure the cache';
  items[3].labelOpts = { tone: 'amber' };
  const flow = column(t, type, items, 128, { gap: 40 });
  const height = flow.bottom + 120;
  return svg({ width: 360, height, ...SR }, [
    defs(t, 360, height),
    heading(t, type, 20, 40, 'Lost state keeps cache work', ['Recovery keeps the refresh work it', 'cannot rule out.']),
    flow.body,
    footnote(t, type, 180, flow.bottom + 48, ['Starting over on purpose (Reset',
      'storage) is different: it archives', 'the state.'], 'undo'),
  ].join('\n'));
}

// ---------- 7. Publishing from Drupal (drupal-editor-flow) ----------

const DR = {
  title: 'Save in Drupal, review, choose what goes live',
  desc: '1: in the Drupal edit form, Save and update preview; live does not change. 2: Open preview shows the '
    + 'version prepared for this review, with Edit in Drupal and Publish to live in its toolbar. 3: back in Drupal, '
    + 'tick the reviewed pages (related lists start unticked) and choose Publish to website. 4: Foliwake checks the '
    + 'content and pictures in Drupal, your review and live; newer saved changes or a failed check stop it, and you '
    + 'review again. 5: a new live version changes only the selected pages. 6: the cache is refreshed; a failed '
    + 'refresh is retried and never takes the publication back.',
};

const DR_CARDS = [
  {
    icon: 'pen', tone: 'teal', title: 'Save and update preview',
    lines: ['in the Drupal edit form;', 'live does not change'],
  },
  {
    icon: 'browser', tone: 'violet', title: 'Open preview', lines: ['the version prepared', 'for this review'],
  },
  {
    icon: 'shieldCheck', tone: 'teal', title: 'Confirm in Drupal',
    lines: ['tick the reviewed pages,', 'then Publish to website'],
  },
  {
    icon: 'lock', tone: 'violet', accent: true, title: 'Foliwake checks',
    lines: ['content and pictures in', 'Drupal, your review, live'],
  },
  {
    icon: 'live', tone: 'amber', accent: true, title: 'New live version',
    lines: ['only the selected', 'pages change'],
  },
  { icon: 'refresh', title: 'Cache refreshed', lines: ['retried if it fails;', 'publishing is never undone'] },
];

const DR_LANES = {
  drupal: { label: 'In Drupal', iconName: 'pen', tone: 'teal' },
  foliwake: { label: 'In Foliwake', iconName: 'cloud', tone: 'violet' },
};

function drupalWide(t) {
  const type = TYPE.desktop;
  const size = { width: 760, height: 592 };
  const xs = [32, 276, 520, 520, 276, 32];
  const step = (spec, i) => card(t, type, { ...spec, layout: 'top', tag: `STEP ${i + 1}`,
    x: xs[i], y: i < 3 ? 112 : 320, w: 208, h: 136 });
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, DR.title, ['Saving is not publishing; opening a preview is not approval.']),
    arrow(t, [[240, 180], [276, 180]]),
    arrow(t, [[484, 180], [520, 180]]),
    arrow(t, [[624, 248], [624, 320]]),
    arrow(t, [[520, 388], [484, 388]]),
    arrow(t, [[276, 388], [240, 388]]),
    ...DR_CARDS.map(step),
    label(t, type, 624, 284, 'Publish to website'),
    arrow(t, [[624, 456], [624, 496], [600, 496]]),
    label(t, type, 360, 496, 'newer saved changes or a failed check: update the preview, review again',
      { tone: 'amber', iconName: 'undo' }),
    footnote(t, type, 380, 556, ['Edit in Drupal from the preview toolbar, then update the preview again.'], 'pen'),
  ];
  return svg({ ...size, ...DR }, body.join('\n'));
}

function drupalPhone(t) {
  const type = TYPE.phone;
  const items = DR_CARDS.map((spec, i) => ({ spec: { ...spec, layout: 'top', tag: `STEP ${i + 1}` }, h: 112 }));
  items[3].label = 'Publish to website';
  const flow = column(t, type, items, 128, { gap: 40 });
  const height = flow.bottom + 184;
  return svg({ width: 360, height, ...DR }, [
    defs(t, 360, height),
    heading(t, type, 20, 40, 'Save, review, publish',
      ['Saving in Drupal is not publishing;', 'opening a preview is not approval.']),
    flow.body,
    footnote(t, type, 180, flow.bottom + 44, ['At step 4, newer saved changes or a', 'failed check stop it:',
      'update the preview, review again.'], 'undo'),
    footnote(t, type, 180, flow.bottom + 124, ['Edit in Drupal from the toolbar,', 'then update the preview again.'],
      'pen'),
  ].join('\n'));
}

// ---------- 8. Live delivery on Cloudflare Workers (worker-delivery) ----------

const WK = {
  title: 'Live delivery on Cloudflare Workers',
  desc: 'Browsers and your app\'s server reach the delivery Worker on your custom domain; for closed pages your '
    + 'app\'s server sends a signed access token. The delivery Worker checks the access rules and the token, and '
    + 'answers from its edge cache, at most 5 minutes old. On a miss it reads through the read broker Worker, which '
    + 'has no public route, checks the same rules again and is the only holder of the read-only storage key. The '
    + 'Foliwake server, in Docker on your host, writes published versions into the R2 bucket and after each '
    + 'publication clears the changed pages from the Worker cache and, optionally, from a Varnish reserve.',
};

const WK_CARDS = {
  browser: { icon: 'browser', tone: 'teal', title: 'Browsers', lines: ['open pages, code, pictures'] },
  app: {
    icon: 'server', tone: 'teal', title: 'Your app\'s server',
    lines: ['closed pages, with a', 'signed access token'],
  },
  delivery: {
    icon: 'globe', tone: 'violet', accent: true, title: 'Delivery Worker',
    lines: ['on your custom domain; checks the access', 'rules and the token; answers from its',
      'edge cache, at most 5 minutes old'],
  },
  broker: {
    icon: 'key', tone: 'violet', title: 'Read broker Worker',
    lines: ['no public route; checks the same rules again;', 'the only holder of the storage key (read only)'],
  },
  bucket: { icon: 'database', tone: 'violet', title: 'R2 bucket', lines: ['published versions, code, pictures'] },
  foliwake: {
    icon: 'cloud', tone: 'violet', accent: true, title: 'Foliwake server',
    lines: ['Docker on your host:', 'admin, sync, preview,', 'publish', muted('not on the readers\' path')],
  },
  varnish: { icon: 'globe', tone: 'slate', title: 'Varnish', lines: ['optional', 'reserve'] },
};

const CF_GROUP = { label: 'Cloudflare', iconName: 'cloud', tone: 'violet' };

function workerWide(t) {
  const type = TYPE.desktop;
  const c = WK_CARDS;
  const size = { width: 760, height: 752 };
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, WK.title,
      ['Readers reach only the Workers; the Foliwake server publishes and clears the cache.']),
    group(t, type, { x: 16, y: 232, w: 488, h: 432, ...CF_GROUP }),
    arrow(t, [[132, 200], [132, 280]]),
    arrow(t, [[376, 200], [376, 280]]),
    arrow(t, [[260, 400], [260, 440]]),
    arrow(t, [[260, 536], [260, 576]]),
    arrow(t, [[560, 280], [560, 336], [488, 336]]),
    arrow(t, [[608, 280], [608, 432]]),
    arrow(t, [[704, 280], [704, 616], [488, 616]]),
    card(t, type, { ...c.browser, x: 32, y: 112, w: 200, h: 88 }),
    card(t, type, { ...c.app, x: 256, y: 112, w: 232, h: 88 }),
    card(t, type, { ...c.delivery, x: 32, y: 280, w: 456, h: 120 }),
    card(t, type, { ...c.broker, x: 32, y: 440, w: 456, h: 96 }),
    card(t, type, { ...c.bucket, layout: 'row', x: 32, y: 576, w: 456, h: 72 }),
    card(t, type, { ...c.foliwake, layout: 'stack', x: 536, y: 112, w: 192, h: 168 }),
    card(t, type, { ...c.varnish, layout: 'stack', x: 552, y: 432, w: 112, h: 112 }),
    label(t, type, 132, 216, 'HTTPS'),
    label(t, type, 376, 216, 'signed access token', { tone: 'amber', iconName: 'key' }),
    label(t, type, 260, 420, 'on a miss'),
    label(t, type, 260, 556, 'read only'),
    label(t, type, 556, 308, 'clears pages', { tone: 'amber' }),
    label(t, type, 608, 384, 'clears too', { tone: 'amber' }),
    label(t, type, 704, 480, 'publishes'),
    footnote(t, type, 380, 704, ['Live changes within seconds of a publication, and within 5 minutes',
      'even if clearing the cache fails.']),
  ];
  return svg({ ...size, ...WK }, body.join('\n'));
}

function workerPhone(t) {
  const type = TYPE.phone;
  const c = WK_CARDS;
  const flow = column(t, type, [
    { pair: [{ ...c.browser, lines: ['open pages,', 'code, pictures'] },
      { ...c.app, title: 'Your app server', lines: ['closed pages,', 'signed token'] }], h: 120 },
    { spec: { ...c.delivery, layout: 'header', lines: ['custom domain; checks the access',
      'rules and the token;',
      'edge cache at most 5 minutes old'] }, h: 120 },
    { spec: { ...c.broker, layout: 'header',
      lines: ['no public route; checks the rules', 'again; only holder of the storage key'] },
      h: 104, label: 'on a miss' },
    { spec: c.bucket, h: 72, label: 'read only' },
  ], 136);
  const groupTop = 136 + 120 + 16;
  const y = flow.bottom + 112;
  const height = y + 376;
  return svg({ width: 360, height, ...WK }, [
    defs(t, 360, height),
    heading(t, type, 20, 40, 'Delivery on Cloudflare Workers',
      ['Readers reach only the Workers; the', 'Foliwake server publishes and clears the cache.']),
    group(t, type, { x: 12, y: groupTop, w: 336, h: flow.bottom - groupTop + 56, ...CF_GROUP, labelAt: 'bottom' }),
    flow.body,
    arrow(t, [[150, y], [150, flow.bottom]]),
    label(t, type, 150, y - 24, 'publishes'),
    arrow(t, [[340, y + 40], [352, y + 40], [352, 336], [340, 336]]),
    label(t, type, 290, y - 24, 'clears pages', { tone: 'amber' }),
    card(t, type, { ...c.foliwake, layout: 'header', x: 20, y, w: 320, h: 120,
      lines: ['Docker on your host: admin, sync,', 'preview, publish', muted('not on the readers\' path')] }),
    arrow(t, [[180, y + 120], [180, y + 168]]),
    label(t, type, 180, y + 144, 'clears too', { tone: 'amber' }),
    card(t, type, { ...c.varnish, layout: 'row', x: 20, y: y + 168, w: 320, h: 64, lines: ['optional reserve'] }),
    footnote(t, type, 180, y + 280, ['Live changes within seconds of a',
      'publication, and within 5 minutes', 'even if clearing the cache fails.']),
  ].join('\n'));
}

// ---------- 9. One host, two systems (partial-host) ----------

const PH = {
  title: 'One host, two systems',
  desc: 'Readers open www.example.com. The CDN in front of it sends each request by its path: /news and every '
    + 'path under it, the section\'s pictures, code and sitemap included, go to the Foliwake delivery service, '
    + 'which reads the published section from your bucket. Every other path goes to your CMS, as before. '
    + 'Moving the next section adds its paths to the CDN rule; taking them out again is the rollback.',
};

const PH_CARDS = {
  reader: { icon: 'browser', tone: 'teal', title: 'Readers', lines: ['open www.example.com'] },
  cdn: {
    icon: 'globe', tone: 'slate', title: 'Your CDN on www.example.com',
    lines: ['sends each request by its path'],
  },
  delivery: {
    icon: 'server', tone: 'violet', accent: true, title: 'Delivery service',
    lines: [{ t: '/news, /news/*', mono: true }, 'pages, pictures and code', 'of the section'],
  },
  cms: {
    icon: 'layout', tone: 'teal', title: 'Your CMS',
    lines: [{ t: '/, /about, /shop/*', mono: true }, 'every other path,', 'as before'],
  },
  bucket: { icon: 'database', tone: 'violet', title: 'Your bucket', lines: ['the published section'] },
};

function partialWide(t) {
  const type = TYPE.desktop;
  const c = PH_CARDS;
  const size = { width: 760, height: 704 };
  const body = [
    defs(t, size.width, size.height),
    heading(t, type, 32, 48, PH.title, ['The CDN sends each path to the system that serves it.']),
    arrow(t, [[380, 184], [380, 224]]),
    arrow(t, [[300, 312], [300, 348], [196, 348], [196, 392]]),
    arrow(t, [[460, 312], [460, 348], [564, 348], [564, 392]]),
    arrow(t, [[196, 528], [196, 568]]),
    card(t, type, { ...c.reader, layout: 'row', x: 260, y: 112, w: 240, h: 72 }),
    card(t, type, { ...c.cdn, layout: 'row', x: 180, y: 224, w: 400, h: 88 }),
    card(t, type, { ...c.delivery, x: 32, y: 392, w: 328, h: 136 }),
    card(t, type, { ...c.cms, x: 400, y: 392, w: 328, h: 136 }),
    card(t, type, { ...c.bucket, layout: 'row', x: 32, y: 568, w: 328, h: 72 }),
    label(t, type, 196, 370, '/news/*', { tone: 'violet' }),
    label(t, type, 564, 370, 'everything else'),
    label(t, type, 196, 548, 'read'),
    footnote(t, type, 560, 600, ['Move a section: add its paths', 'to the CDN rule. Roll back:', 'take them out.'],
      'undo'),
  ];
  return svg({ ...size, ...PH }, body.join('\n'));
}

function partialPhone(t) {
  const type = TYPE.phone;
  const c = PH_CARDS;
  const flow = column(t, type, [
    { spec: c.reader, h: 72 },
    { spec: { ...c.cdn, title: 'Your CDN', lines: ['on www.example.com: sends', 'each request by its path'] },
      h: 88, label: 'request' },
    { pair: [{ ...c.delivery, lines: [{ t: '/news/*', mono: true }, 'the section'] },
      { ...c.cms, lines: ['every other', 'path, as before'] }], h: 136 },
  ], 128);
  const y = flow.bottom + 40;
  const height = y + 72 + 120;
  return svg({ width: 360, height, ...PH }, [
    defs(t, 360, height),
    heading(t, type, 20, 40, PH.title, ['The CDN sends each path to the', 'system that serves it.']),
    flow.body,
    arrow(t, [[96, flow.bottom], [96, y]]),
    label(t, type, 96, y - 20, 'read'),
    card(t, type, { ...c.bucket, layout: 'row', x: 20, y, w: 320, h: 72 }),
    footnote(t, type, 180, y + 120, ['Move a section: add its paths to the', 'CDN rule. Roll back: take them out.'],
      'undo'),
  ].join('\n'));
}

// ---------- writing the files ----------

const DIAGRAMS = {
  publishing: { wide: publishingWide, phone: publishingPhone },
  delivery: { wide: deliveryWide, phone: deliveryPhone },
  releases: { wide: releasesWide, phone: releasesPhone },
  'preview-publish-flow': { wide: previewWide, phone: previewPhone },
  'publication-cache-flow': { wide: cacheWide, phone: cachePhone },
  'state-recovery-flow': { wide: recoveryWide, phone: recoveryPhone },
  'drupal-editor-flow': { wide: drupalWide, phone: drupalPhone },
  'worker-delivery': { wide: workerWide, phone: workerPhone },
  'partial-host': { wide: partialWide, phone: partialPhone },
};

/** The file name of one version: `delivery.svg`, `delivery-dark.svg`, `delivery-phone-dark.svg`. */
export function fileName(name, layout, theme) {
  const parts = [name, layout === 'phone' ? 'phone' : '', theme === 'dark' ? 'dark' : ''];
  return `${parts.filter(Boolean).join('-')}.svg`;
}

function main() {
  mkdirSync(OUT, { recursive: true });
  for (const [name, layouts] of Object.entries(DIAGRAMS)) {
    for (const [layout, draw] of Object.entries(layouts)) {
      for (const theme of Object.values(THEMES)) {
        const file = fileName(name, layout, theme.name);
        console.log(file);
        writeFileSync(path.join(OUT, file), draw(theme));
      }
    }
  }
}

main();
