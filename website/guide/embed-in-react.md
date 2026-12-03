# Embed Foliwake pages in a React or Next app

A React, Next or other app can show Foliwake pages inside its own layout,
with the page's blocks working inside it.
The guides are on the SDK docs site:

- [Embed pages in a Next.js app](https://sdk.foliwake.org/embed/next.html)
- [Embed pages in another React app](https://sdk.foliwake.org/embed/react.html)
- [Other frameworks, or none](https://sdk.foliwake.org/embed/other-frameworks.html)
- [Troubleshooting](https://sdk.foliwake.org/embed/troubleshooting.html)
- [Package reference](https://sdk.foliwake.org/reference/)

On the engine side, the site's origin must send `X-Code-Release` with every `.plain.html` (plain/2),
and the site's code must contain a blocks module released through a [code release](/guide/code-rollout).
For a local site to try it against, run the [quickstart](/guide/quickstart).
