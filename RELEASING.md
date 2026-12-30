# Releasing the engine

A release is asked for in `CHANGELOG.md` and approved by a person on GitHub. Nobody pushes a tag or an image by hand.
The `foliwake` command line and the packages for site code are released from
[foliwake-js](https://github.com/foliwake/foliwake-js) and have numbers of their own.

## Numbers

- **`0.x.Y`**, a patch: fixes only. Nothing to do by hand, and no upgrade of stored state.
- **`0.X.0`**, a minor: may break something and may upgrade stored state. The notes say so.
- Fixes go into the newest release only, security fixes too.
- A number is higher than every one before it, and is never used twice.

## Before the first release: set up GitHub {#setup}

Only an administrator of the repository can do this. The workflow refuses to release while the first step is missing;
**it cannot see the others**, so do them first.

1. **Environment.** Settings › Environments › New environment, name `engine-release`:
   - **Required reviewers**: at least one person. Leave **Prevent self-review** off when the same person merges and
     approves: with it on, nobody else could.
   - **Allow administrators to bypass configured protection rules**: off.
   - **Deployment branches and tags** › Selected branches and tags › add the branch `main`.
   - No secrets: the release needs none.
2. **Tags.** Settings › Rules › Rulesets › New tag ruleset, enforcement **Active**, target `v*`: **Restrict updates**,
   **Restrict deletions** and **Block force pushes**, with an empty bypass list. **Restrict creations** as well only if
   the bypass list can hold the app "GitHub Actions": otherwise the release itself could not make its tag.
3. **Immutable releases.** Settings › General › Releases › **Enable release immutability**: a published release then
   keeps its files and its tag.
4. **Main.** Its ruleset must keep blocking force pushes and deletions: the order of all engines is counted on it.
5. The repository variable `IMAGE_PUBLISH_ENABLED` is `true` (it is needed for `:main` too), and the package
   `ghcr.io/foliwake/foliwake` gives this repository the role **Write** or **Admin** (Package settings › Manage Actions
   access).

## Make a release

1. **Prepare a pull request** with a section at the top of `CHANGELOG.md`, below `## Unreleased`, made from the pull
   requests since the last tag:

   ```md
   ## 1.2.3 (2027-01-12)

   ### Security

   - What was wrong, whom it concerns, and what to do.
   ```

   Only these headings, only those needed, in this order: **Breaking**, **Update order**, **Security**, **New**,
   **Fixed**. `Security` makes every server without this release warn its owner; `Breaking` is said in the notice.
2. **Go through the checklist** for a release in the pull request template. The full test suite does not run on GitHub.
3. **Merge it.** The workflow *Engine release* checks the section, runs the tests on that commit, builds the image for
   both platforms once and pushes it without a name, and runs the smoke test against it: with this checkout's command
   line and with the newest published one.
4. **Approve it.** The page of the run shows the notes. The waiting job names the number, the commit and the digest. To
   try the image first: `foliwake docker install try --image ghcr.io/foliwake/foliwake@sha256:…`.
5. **What happens then**, in this order: the tag with the digest in its text, `:1.2.3`, the attestation, the release
   page with its notes and `releases.json`, `:1.2`, `:latest`. For a short time the page is there and `:latest` is still
   the old image; `:1.2.3` works by then.

To check an image: `gh attestation verify oci://ghcr.io/foliwake/foliwake:1.2.3 --repo foliwake/foliwake`.

## Change your mind

- **Before the approval**: correct the section, or take it out, in another pull request. Then **reject** the waiting
  run: runs wait for each other, so the next one starts only when this one has ended. An old run that is started again
  releases nothing that `main` does not ask for any more.
- **After the tag**: finish the release. To take something back, release the next number.
- **After the release** the notes may be edited on GitHub. Leave its files, its tag and its images alone.

## A release that stopped {#stopped}

Start the run again: **Re-run failed jobs** keeps the image that was approved, **Re-run all jobs** works too. Every step
looks first at what is there, does what is missing, and stops at what is different. Once the tag exists, nothing is
built again: the image is the one that the tag names. The next release is refused until this one is finished.

GitHub starts a run again only for 30 days. After that, merge any change of `CHANGELOG.md` whose newest section is still
this release: its run finishes it, with the tag's commit and image.

What the messages mean:

| The run says | Do this |
| --- | --- |
| no required reviewer | The [set-up](#setup) is missing. Then start the run again. |
| … is not finished | Finish that release first. |
| … was never released | An older section has no release: move its notes into the new one, or take it out. |
| the image or the tag was not made by a release | Somebody made it by hand. Find out who and why before you delete it. |
| `:latest` leads to an image that no release made | Somebody moved it. Lead it back to the last release, then start again. |
| GitHub's latest release is another one | Mark the release as the latest on its page, then start the run again. |
| status 403 for `git/refs` | See below. |

GitHub may refuse the tag when workflow files on `main` have changed since the commit of the release: a workflow's own
token may not touch them. This was not tried. If it happens before there is a tag, take the section out and ask for the
release again with a newer commit. So merge no change of `.github/workflows/` while a release waits.

## After a release

1. In foliwake-js: try and pin the new engine, and release the command line if it needs something of it.
2. Look at the release page, and at the dashboard of a server that follows `:latest`: after a day it names the release.
