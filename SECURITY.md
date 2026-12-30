# Security policy

## Reporting a vulnerability

Please report security issues **privately**, never in a public issue, pull request or discussion.

Use GitHub's private vulnerability reporting: on this repository, open **Security → Report a vulnerability**. Include
the version or commit, what an attacker can do, and the steps to reproduce it. If you cannot use GitHub, write to
**team@foliwake.org**.

You get an answer within three working days. We confirm the issue, agree a disclosure date with you, release the fix
and then publish an advisory that credits you, unless you prefer not to be named.

## Supported versions

Foliwake is in public beta. Security fixes go into the latest release; there are no long-term support branches yet.

## Scope

In scope: the engine (CLI, dashboard and API, preview and delivery, the Docker image), the content-source plugins in
`plugins/` and the delivery packages in `packages/`. The app packages and `create-foliwake` live in
[foliwake/foliwake-js](https://github.com/foliwake/foliwake-js) and have their own policy.

Hardening that is known and documented as missing is listed in
[website/reference/limitations.md](website/reference/limitations.md) and, with details, in
[docs/engine-limits.md](docs/engine-limits.md); reports that show such a gap is exploitable in
practice are still welcome.
