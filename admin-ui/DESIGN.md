---
name: Foliwake dashboard
description: The admin of a Foliwake server, set as a calm proof room where a reviewed preview is what goes live.
colors:
  proof-paper: "#f2f3ef"
  proof-sheet: "#fcfcfa"
  press-ink: "#17201b"
  quiet-ink: "#4d5651"
  rule: "#d9dcd5"
  rail: "#e9ebe5"
  leaf-green: "#0b603c"
  leaf-wash: "#e2ece4"
  vermilion: "#b23a1d"
  vermilion-wash: "#f7e6df"
  process-cyan: "#0a6584"
  process-wash: "#e0eef2"
  done-green: "#1a6b3a"
  done-wash: "#e1eee4"
  amber: "#875008"
  amber-wash: "#f5ead6"
  crimson: "#a4202e"
  crimson-wash: "#f7e4e5"
  night-paper: "#101312"
  night-sheet: "#161a18"
  night-ink: "#ebe8df"
  night-leaf: "#8fd6a9"
  night-vermilion: "#ff8d6b"
  night-cyan: "#6ec8e3"
typography:
  display:
    fontFamily: "Newsreader, Georgia, serif"
    fontSize: "1.875rem"
    fontWeight: 450
    lineHeight: 1.15
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Schibsted Grotesk, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "Schibsted Grotesk, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Schibsted Grotesk, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.35
  code:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.75rem"
rounded:
  sm: "2px"
  md: "4px"
  lg: "6px"
  xl: "10px"
spacing:
  hairline: "4px"
  tight: "8px"
  group: "16px"
  section: "24px"
  page: "32px"
components:
  button-primary:
    backgroundColor: "{colors.leaf-green}"
    textColor: "{colors.proof-sheet}"
    rounded: "{rounded.md}"
    height: "36px"
    padding: "8px 16px"
  button-outline:
    backgroundColor: "{colors.proof-sheet}"
    textColor: "{colors.press-ink}"
    rounded: "{rounded.md}"
    height: "36px"
  badge-changed:
    backgroundColor: "{colors.vermilion-wash}"
    textColor: "{colors.vermilion}"
    rounded: "{rounded.sm}"
  badge-done:
    backgroundColor: "{colors.done-wash}"
    textColor: "{colors.done-green}"
    rounded: "{rounded.sm}"
  card:
    backgroundColor: "{colors.proof-sheet}"
    rounded: "{rounded.xl}"
    padding: "20px"
  nav-current:
    backgroundColor: "{colors.proof-sheet}"
    textColor: "{colors.leaf-green}"
    rounded: "{rounded.md}"
---

# Design System: Foliwake dashboard

Tokens live in `src/index.css` (`:root` for light, `.dark` for dark). This file explains how to use them.
The public site foliwake.org has its own DESIGN.md ("the printer's proof"); the dashboard is the same world,
quieter, because people come here to work.

## Overview

**Creative North Star: "The proof room at work"**

Foliwake promises that the preview is what goes live: someone reviews a proof, and exactly that proof is
printed. The dashboard is the room where that happens every day. It borrows the proof room's near-neutral
paper, its press ink and its three inks with one job each, and nothing else: navigation, tables, forms and
dialogs stay the standard controls people already know.

Density is that of a working tool: 14 px body text, compact tables, cards only where a topic needs its own
sheet. The brand shows in exact details: the serif of page titles, the green of every action, the
vermilion mark on whatever changed, the cyan of code.

**Key Characteristics:**

- Near-neutral proof paper, not cream and not green.
- One serif voice (page titles and the sign-in title); everything else in one grotesque.
- Three inks, each with one meaning; state colours only where they carry a state.
- Flat sheets with hairline rules; shadows only on things that float (dialogs, drawers).
- The source → preview → live strip is one ruled sheet: the product's signature.

## Colors

Paper and ink are near-neutral; colour arrives only as an ink with a job.

### Primary

- **Leaf green** (`leaf-green`, dark `night-leaf`): the brand and every action: primary buttons, links,
  focus rings, the current place in the navigation, selected rows and checkboxes.

### Secondary

- **Vermilion** (`vermilion`, dark `night-vermilion`): the proofreader's mark. Changes waiting to go live:
  the "Changed" and "New page" states of a page, a step of the strip that has work waiting, the count of
  pages that differ.

### Tertiary

- **Process cyan** (`process-cyan`, dark `night-cyan`): site code. Today: the Code screen's title icons; the
  `code` badge variant is there for code states. Never used for text links.

### Neutral

- **Proof paper** (`proof-paper`): the page ground.
- **Proof sheet** (`proof-sheet`): cards, tables, inputs, dialogs; a sheet lying on the paper.
- **Rail** (`rail`): the sidebar, a second neutral layer one step deeper than the paper.
- **Press ink** (`press-ink`) and **quiet ink** (`quiet-ink`, 6.8:1 on paper): text and secondary text.
- **Rule** (`rule`): borders and table rules.

### State colours

Done (`done-green` on `done-wash`), waiting or degraded (`amber` on `amber-wash`) and failed (`crimson` on
`crimson-wash`). Every state also has an icon or a word; colour is never the only cue.

### Named Rules

**The One Job Rule.** Each ink has one meaning. Green acts, vermilion marks a change, cyan is code. A colour
that does not carry its meaning is removed, not muted.

**The Paired Text Rule.** Every text token passes 4.5:1 on every surface it is used on, in both themes
(checked pair by pair when tokens change). Status text on its own wash is a pair too.

## Typography

**Display Font:** Newsreader (variable, optical size), with Georgia, serif.
**Body Font:** Schibsted Grotesk (variable), with system-ui, sans-serif.
**Label/Mono Font:** the platform monospace stack, only for commands, paths, IDs and hashes.

**Character:** a newspaper serif names the room; a grotesque drawn for a news publisher does the work.
Both are SIL OFL 1.1 and self-hosted in `src/assets/fonts/` with their licences.

### Hierarchy

- **Display** (450, 1.875rem, 1.15): the h1 of a screen and of the sign-in page. Nowhere else.
- **Title** (600, 1rem): h2 headings of cards and sections.
- **Subtitle** (600, 0.875rem): h3 inside cards.
- **Body** (400, 0.875rem, 1.5): text, table cells, form values.
- **Label** (500, 0.75rem): badges, table heads, hints, metadata.

### Named Rules

**The 12 px Floor.** No functional text is smaller than 0.75rem (12 px), `<small>` included.

**The Proportional Time Rule.** Times keep proportional figures: Schibsted Grotesk's tabular colon opens
"10:14" into "10 : 14". Use `tabular-nums` only on a column of plain numbers.

## Layout

A rail of 15rem (the seven site screens, and Installation closed at its foot) beside a column of the topbar
(site switcher, running work, account menu) and the content. The content is centred in the area right of the
rail, at most as wide as its screen needs: 96rem for the storage graph, 75rem for Pages, 68rem for
History's two panes, 60rem for the others; below that width it fills the area, with 32 px gutters (16 px on a
phone). At 767 px and below the rail is a sheet opened from the topbar's menu button, and a screen may put its
main action into the sticky action bar at the bottom (`PhoneActionBar`). Spacing comes from a 4 px base: 8 inside
a group, 16 between groups, 24 between sections, 32 around the page. A page header has more space below the
description than above the title.

## Elevation & Depth

Flat by default: depth is paper on paper. A sheet is told apart from the ground by tone and a hairline
rule, not by a shadow. Only what floats above the page casts a shadow: dialogs and drawers
(`0 12px 32px -12px` of ink at 25 %), over a scrim of press ink (`--scrim`).

**The Flat Sheet Rule.** Cards, tables, inputs and buttons have no shadow at rest.

## Shapes

Crisp corners of a cut sheet: 4 px on controls and badges, 6 px on tooltips and small boxes, 10 px on
cards and dialogs. Pills only for avatars and the running-operations chip.

## Components

### Buttons

- **Shape:** 4 px corners, 36 px high (32 small, 40 large).
- **Primary:** leaf green with sheet-white text. One primary per area.
- **Outline:** a sheet with a rule; the default for secondary actions.
- **Hover / Focus:** hover deepens the fill or tints with leaf wash; focus is a 3 px leaf-green ring.
- **Text buttons and links:** leaf green, underline on hover, a hit area of at least 24 px (44 px on touch).

### Disclosures

- A `<summary>` carries a small chevron drawn in the icon stroke (no browser triangle); it turns when open.

### Plain server pages (sign-in, /device)

- The same tokens inline (`src/shared/plain-page-style.ts`), a sheet on paper, Approve as the primary.
- Their policy loads no fonts, so the title falls back to Georgia and the text to the system sans.

### Chips (badges)

- **Style:** a wash of the state colour with the state colour as text, 2 px corners, an icon first.
- **State:** changed and new are vermilion; done is done green; waiting is amber; failed is crimson.

### Cards / Containers

- **Corner Style:** 10 px.
- **Background:** proof sheet on proof paper.
- **Shadow Strategy:** none (Flat Sheet Rule).
- **Border:** one hairline rule.
- **Internal Padding:** 20 px.

### Inputs / Fields

- **Style:** a sheet with a rule, 4 px corners, 36 px high.
- **Focus:** the leaf-green ring.
- **Error / Disabled:** crimson rule and message; disabled at half opacity.

### Navigation

- **One stop per item:** each destination is one link; the current one carries `aria-current="page"`.
- **Topbar popovers** (sites, account) are disclosures of links and buttons, not ARIA menus; Escape closes
  them and returns focus to their button. The role is said once, in the account menu.
- **Default:** ink at 80 % on the rail.
- **Hover:** a deeper rail tint.
- **Current page:** a proof sheet with a rule, leaf-green text and icon, semibold. Never the same as hover.

### Finishing what stopped halfway

One small outline button, «Finish it», under the sentence that says what stopped, never a primary: the area keeps its
own. A line above says what it does. While it works the button keeps its place and the keyboard, with a spinner; the
result takes its place as text, and the focus. It asks in a dialog only when live may change, and names what may go
live. A failure is crimson text with the next step, and the button stays.

### The proof strip (source → preview → live)

One ruled sheet in three columns, not three cards. A numbered register line runs across its top: each step
has a serif numeral; the step that holds work waiting carries the vermilion mark, a failing one crimson.

### The storage graph

Cards in three columns on the paper, joined by quiet lines (`--input`); the lines and cards a selected card belongs
to turn leaf green, the rest dims. A card says its state with an icon and a word: a missing file has a crimson rule
on crimson wash. In a comparison, added and changed carry the vermilion badge; removed is a dashed card with a
neutral one. What a page uses now and what it only used in the version before are never one list: a line only the
version before had is dashed, one that is new between cards that stayed is vermilion, and the panel names both apart.
Tab goes through every card in reading order and moves a card outside the canvas into view. Cards open at a size
where text keeps the 12 px floor, or as near it as the canvas allows; the drawing library (`@xyflow/react`) is loaded
with this screen only.

### A model in the details

A 3D model stands on a middle grey that is the same in both themes, so a white and a black model are both seen; a faint
grid lies under it, which says which way is up and whether it floats. The light is neutral and comes from over the
shoulder of whoever looks. It never turns by itself. The drawing library (three.js) is loaded with the first model that
somebody opens.

### A drawing, a text or a PDF in the details

An SVG lies on a quiet chequer of two middle greys, the same in both themes, so black and white lines are both seen.
Text is 12 px in a box of its own that scrolls by itself, up to 20 rem high; a table has its head fixed and scrolls
sideways in there, never the drawer. A line above says how much of the file is shown. A PDF has the toolbar and the
colours of the browser. What can be closed has its button above it, before the keyboard goes into the file.

### The full window

A model, a drawing, a text or a PDF grows over the whole window from where it stands, and goes back there: one frame
for all of them, on the background of the page. A bar above keeps the name, the version and the way back in view; the
rest is for the file. A table takes the whole width, a text lines of at most 100 letters. Nothing moves on the way: no
animation.

### The picture viewer

A picture of Media over the whole window, on the muted neutral of an empty picture frame: no scrim and no black room, the
tones of the theme stay. A bar above names the picture, its version and its size; one below has the list, the versions and
the zoom. Two versions lie at one zoom and place, beside each other, or on a phone one after the other in one place. What
is not shown pixel for pixel is said in words between the picture and the lower bar.

## Do's and Don'ts

### Do:

- **Do** use leaf green for anything a person can act on, and for nothing else.
- **Do** mark every change waiting to go live with vermilion, with a word or icon beside it.
- **Do** keep text at 12 px or larger and targets at 24 px or larger (44 px on touch).
- **Do** check every text pair in both themes when a token changes.

### Don't:

- **Don't** add shadows to sheets at rest, gradients, glass or coloured side stripes.
- **Don't** use the serif outside screen titles.
- **Don't** use cyan or vermilion for links or buttons.
- **Don't** add eyebrow labels above headings.
