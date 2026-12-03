# Throwaway spike: CSP and runtime blocks under Next 16 Cache Components

Not shipped, not part of the pnpm workspace. It produced the evidence for the React and Next package design and can be deleted once that is reviewed.

```sh
pnpm install --ignore-workspace && pnpm build
node check.mjs A                 # CSP 'self' 'unsafe-inline' (decided)
node check.mjs B                 # nonce on /lessons and /preview
CSP_B_HASH=1 node check.mjs B    # nonce + hash of React's inline $RT script
```

`stub-origin.mjs` is a plain/2 stub (X-Code-Release, a code release with relative chunks, CSS, font and image);
`spike-pkg/dist` stands in for a package build (`'use client'`, `webpackIgnore`/`turbopackIgnore`, packaged
`'use cache'`). Playwright uses the system Chrome (`CH=chrome`).

`package.json` pins Next 16.4.3 (the last run). For the 16.2 row of §12.1:
`pnpm add --ignore-workspace next@16.2.12 && pnpm build`.
