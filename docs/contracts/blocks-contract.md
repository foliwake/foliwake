# Blocks contract `foliwake-blocks/2`

Status: 2.0, 2026-11-12. Replaces `foliwake-blocks/1` (0.1, 2026-11-10), which carried one site's lesson model
(modes `practice`/`exam`/`review`, answers, verdicts) in its core; the owner decided the contract is project
agnostic. Types: `@foliwake/blocks-contract` (the core) and `@foliwake/blocks-contract/assessment` (an
extension). Minor versions only add; a new major changes anything else. There is no compatibility layer for
major 1: its only consumers (the engine and the site frontend) move together.

## 1. Two levels

- **A block** is one folder `components/<name>/` of a code release. Its module's default export is
  `init(root, host, meta?)` (`BlockInit`): it initialises one root and returns `{ dispose() }` (`BlockHandle`),
  or a promise of it when its setup is async. A second call on the same root returns the first result.
  `meta` (`BlockMeta`, optional) is what a loader knows about the block: its `name` and its own labels `ui`
  (by UI language, then key). The loader of `foliwake create` projects passes it from `components/components.json`;
  a loader that does not know them passes no `meta`, and a block falls back.
- **A blocks module** is optional: a release may contain one at the app's `app.blocks.entry` (for example
  `scripts/blocks.js`). Apps that embed bodies (`@foliwake/client`) import it:

```ts
export const BLOCKS_CONTRACT: { major: 2; minor: number; eventPrefix?: string };
export function mountBlocks(container: Element, host?: BlockHost): { ready: Promise<MountReport[]>; dispose(): void };
```

- `mountBlocks` finds every `[data-component]` root inside `container`, loads only what the release declares
  (`components/components.json`), and initialises each root once. It marks each root with
  `data-component-status` = `loading` | `ready` | `error` (`MountStatus`). Every URL resolves against the
  module's own URL (`import.meta.url`), so a release only ever loads its own files. The same file serves a
  Foliwake page and any app that embeds the body.
- `ready` resolves with one report per root (`MountReport`): `{ root?, name, key, status: 'ready' | 'error' |
  'disposed', code? }`.
- `dispose()` is idempotent. It ends listeners, timers and islands of the mounted blocks, and leaves the DOM as
  it is. An app that mounts the same element again first restores the body (§5).
- `eventPrefix`: the prefix the release's blocks emit events with. Without it, the app's configured prefix is
  assumed.
- Blocks keep their state per root, never per module (a module stays cached for the document's life).
- Blocks never use inline `<script>`, `eval`, `new Function` or `<style>` elements. They load only from their
  own code release. Inline `style` attributes are allowed (CSP `style-src 'unsafe-inline'` in strategy A).

## 2. The host

The core host (`HostCore`) knows no kind of site:

```ts
interface HostCore {
  contract: { major: 2; minor: number };
  shell: string;                 // 'foliwake' | 'next' | 'react' | 'webview' | …
  htmlContract: string;          // X-Html-Contract of the body
  channel: 'live' | 'preview';
  env?: string;                  // 'local' | 'preview': loader notices before failed roots
  mode?: string;                 // the site's own mode of the page; its values belong to the site
  lang: string; uiLang: string;
  labels?: Record<string, string>; // the app's translations of block chrome; win over a block's `ui`
  theme: 'light' | 'dark'; reducedMotion: boolean;
  signal: AbortSignal;           // aborted on dispose
  keyOf(root: Element): string;
  media?(url: string, hint?: { width?: number }): string;
  track?(name: string, data: Record<string, unknown>): void;
  react?: { createElement; createRoot }; // the app's React (from react and react-dom/client)
  has(feature: string): boolean;
}
type BlockHost<Ext extends object = {}> = HostCore & Ext;
```

An optional member is used only when `has(name)` is true. A missing one means "fall back", never "throw". This
holds for an extension's members too. `@foliwake/client`'s `createHost` (used by `@foliwake/react`) reads the
app's members at call time, so newer data takes effect without a remount; it reads an extension's members
through as the app gives them and never calls an app function after dispose.

`react` (optional, `has('react')`): blocks that render with React use the app's React when the host gives it,
so an embedded page runs one React; without it they load their own (for example the vendored
`scripts/vendor/react.js` of a `foliwake create --react` project). `@foliwake/client` and `@foliwake/react`
forward the app's `host.react`; they never supply one themselves.

`mode`: a page's mode is a token of the site (`[a-z][a-z0-9-]`, at most 32 characters). `@foliwake/server`'s
`preparePage({ mode })` puts it in the page (and its identity); an app's `host.mode` wins over it. The engine
gives it no meaning, with one exception: `exam` is refused by `preparePage` until the origin strips answers
from exam bodies (the assessment extension's exam, §4).

## 3. Events

Blocks dispatch bubbling `CustomEvent`s named `<prefix>:<type>` on their root. `detail` always has `key` and
`block`, plus the type's fields. The core types (`CoreEventDetails`):

| Type | Detail besides `key`, `block` |
| --- | --- |
| `ready` | `{ contract: number }`: setup finished; the block sends it, or the block-kit `foliwake` does after setup when the block did not (block-kit 1 does not) |
| `error` | `{ code: string; message: string; recoverable: boolean }` |

`BlockEvents<Ext>` adds an extension's types; a type both name gets both details. Events are the only channel
from blocks to the app; blocks never call into the app's React tree. `@foliwake/client` delivers the core types
and the ones the app names (`events` of `mountFoliwakePage`, `types` of `subscribeBlockEvents` and
`useFoliwakeEvents`); a block's own types (the `toggle` of `blocks new --js`) reach only apps that name them.

## 4. Extension `/assessment`

`@foliwake/blocks-contract/assessment` is the vocabulary of blocks that ask and grade:

- host members (`AssessmentHostMembers`): `mode?: 'practice' | 'exam' | 'review'`, `policy?: { retry?: boolean }`,
  `saved?(key): SavedAnswer | null`, `check?(key, answer, { signal }): Promise<Verdict>`;
- types: `Answer` `{ selected, refused? }`, `Verdict` `{ correct, correctIds?, reveal? }`, `SavedAnswer`
  (`Answer` + `correct`, `verdict?`, `pending?`);
- events (`AssessmentEventDetails`): `ready` adds `{ required, restored }`; `select` `{ selected }`; `check`
  (`Answer`); `answer` (`Answer` + `{ correct, graded: 'local' | 'host' }`); `reset` `{ reason: 'retry' |
  'host' }`; `complete` `{}`.

`AssessmentHost = BlockHost<AssessmentHostMembers>`, `AssessmentEvents = BlockEvents<AssessmentEventDetails>`.
An app passes them as type arguments (`mountFoliwakePage<AssessmentHostMembers, AssessmentEvents>`) and names
the event types in `events`. What a site does with them (its key format, its own modes, its prefix) is the
site's profile, kept in the site's repository.

## 5. Apps that mount blocks

- Body and code come together: an app mounts a body only with the code release named by the body's
  `X-Code-Release` (plain/2). Without the header (plain/1), the body is shown static.
- An app restores the body's HTML before a second mount on the same element (StrictMode, Fast Refresh).
- **Stylesheets:** `mountBlocks` adds its stylesheet links with `data-component-css="<name>"` and
  `data-code-release="<cd>"`. It does **not** remove links of other releases. The app owns removal: it counts
  mounts per code release and removes a release's links when its last mount disposes. Two releases mounted at
  once share no styles and may conflict; this is documented as unsupported for styling.
- Major mismatch (`BLOCKS_CONTRACT.major` ≠ the app's `app.blocks.contract`): not mounted, body static, error
  `BLOCKS_CONTRACT_UNSUPPORTED`.

## 6. Changes from `foliwake-blocks/1`

| 1 | 2 |
| --- | --- |
| `BlockHost.mode: 'practice' \| 'exam' \| 'review'` (required) | `mode?: string` (the site's); the three values are `AssessmentMode` |
| `policy`, `saved`, `check` on the host | `AssessmentHostMembers` |
| `Answer`, `SavedAnswer`, `Verdict` | `@foliwake/blocks-contract/assessment` |
| seven event types | core `ready` (`{ contract }`) and `error`; the other five are the extension's; `ready`'s `required` and `restored` too |
| `BlockReport` | `MountReport` (+ `MountStatus`) |
| — | `BlockInit`, `BlockHandle`, `BlockMeta` (the block level, `init(root, host, meta)`) |
| `FoliwakeEvent<T>` | `FoliwakeEvent<Events, T>`, a union narrowed by `type` |
| `FoliwakePageData.mode` (`practice` by default) | `string \| null` (none by default) |
| `@foliwake/client` delivers seven types | the core types and those in `events` |

## 7. Coordination

- A site frontend implements the contract in its `scripts/blocks.js` and keeps its profile (its modes, its
  keys `<slide>/<n>`, its own prefix, its events) in its own docs. To move to 2 it sets
  `BLOCKS_CONTRACT.major` to 2, types its host and events with `/assessment`, and its app names the assessment
  event types in `events` and passes `mode: 'practice'` (no longer the default).
- block-kit is the module `foliwake` (`site-kit/block-kit.js`, in every release at `_foliwake/block-kit.js`):
  `defineBlock(name, (fields, ctx) => …)` writes a block's `init(root, host, meta)`, sends `ready` after setup
  and emits `<prefix>:<type>` with `{key, block}`. Pages map the specifier with an import map
  (releases-delivery.md, engine files amendment 2); an app's code proxy serves `_foliwake/` like `scripts/`.
