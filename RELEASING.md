# Releasing the engine

A release is asked for in `CHANGELOG.md` and approved by a person on GitHub. Nobody pushes a tag or an image by hand.
The `foliwake` command line and the packages for site code are released from
[foliwake-js](https://github.com/foliwake/foliwake-js) and have numbers of their own.

## Numbers

- **`0.x.Y`**, a patch: fixes only. Nothing to do by hand, and no upgrade of stored state.
- **`0.X.0`**, a minor: may break something and may upgrade stored state. The notes say so.
- Fixes go into the newest release only, security fixes too.
- A number is higher than every one before it, and is never used twice, not even one that was
  [given up](#give-up).

## Before the first release: set up GitHub {#setup}

Only an administrator of the repository can do this, in this order. The release workflow refuses to run without the
switch and without a reviewer; **it cannot see the rest**.

**The switch of the images.** `ENGINE_IMAGES_ENABLED` replaces `IMAGE_PUBLISH_ENABLED`, which older definitions of the
workflow *Docker image* obey: a run from before, started again, moves `:main` back to its old image, and a tag `v*` on
an old commit publishes a numbered one. In this order `:main` is published all the time:

1. **Package.** `ghcr.io/foliwake/foliwake` is public and gives this repository the role **Write** or **Admin** (Package
   settings › Manage Actions access).
2. Create the repository variable `ENGINE_IMAGES_ENABLED` with the value `true` (Settings › Secrets and variables ›
   Actions › Variables). The old workflow does not know it, so nothing changes yet.
3. Wait until no run of *Docker image* on `main` is in progress, and start no older one again from now on.
4. Merge the new workflows. When the run of *Docker image* on that commit is green, compare: `docker buildx imagetools
   inspect ghcr.io/foliwake/foliwake:main` shows the digest that the step **The image is whole** of its job `build`
   printed. The upload after it prints a digest too: that one is of an archive, not of the image.
5. Set `IMAGE_PUBLISH_ENABLED` to `false`. **Not earlier**: until the merge it is what publishes `:main`. Then **compare
   again**, with the digest of the same step. If it is another one and nothing was merged since, an older run came
   between: run all jobs of the newest run on `main` again.
6. 30 days after the merge, take the entry about `:main` out of `website/reference/limitations.md`. GitHub starts no
   older run again then. Before that it may: GitHub does not say whether such a run sees the new value of a variable.

**If the merge does not publish `:main`**, look at the digest first, as in step 4: a job that failed at the very
end may have moved the name. Otherwise `:main` is the image from before.

- **Again:** open the newest run of *Docker image* on `main` and choose **Re-run failed jobs**; after 3 days **Re-run
  all jobs**, because the built image is kept no longer. An older run does not help: it leaves `:main` alone.
- **The variable of step 2 was missing**, as the job `switch` says: create it, and choose **Re-run all jobs** at once.
  The failed job alone is not enough: the run has built an image that is not kept and says nothing of its commit.
- **Back:** when it fails again and again, revert the merge in a pull request, with `IMAGE_PUBLISH_ENABLED` at `true`.
  The merge of that brings the old workflow back, and its run publishes `:main`. The old variable alone does nothing:
  the workflow on `main` does not read it. Until then `:main` stays where it is.

**The release.**

7. **Environment.** Settings › Environments › New environment, name `engine-release`:
   - **Required reviewers**: at least one person. Leave **Prevent self-review** off when the same person merges and
     approves: with it on, nobody else could.
   - **Allow administrators to bypass configured protection rules**: off.
   - **Deployment branches and tags** › Selected branches and tags › add the branch `main`.
   - No secrets: the release needs none.
8. **Tags.** Settings › Rules › Rulesets › New tag ruleset, enforcement **Active**, target `v*`: **Restrict updates**,
   **Restrict deletions** and **Block force pushes**, with an empty bypass list. **Restrict creations** as well only if
   the bypass list can hold the app "GitHub Actions": otherwise the release itself could not make its tag.
9. **Immutable releases.** Settings › General › Releases › **Enable release immutability**: a published release then
   keeps its files and its tag.
10. **Main.** Its ruleset must keep blocking force pushes and deletions: the order of all engines is counted on it.

## Make a release

1. **Prepare a pull request** with a section at the top of `CHANGELOG.md`, below `## Unreleased`, made from the pull
   requests since the last release:

   ```md
   ## 1.2.3 (2027-01-12)

   ### Security

   - What was wrong, whom it concerns, and what to do.
   ```

   Only these headings, only those needed, in this order: **Breaking**, **Update order**, **Security**, **New**,
   **Fixed**. `Security` makes every server without this release warn its owner; `Breaking` is said in the notice. A
   heading stands at the start of its line; anything that Markdown could read as another heading is refused.
2. **One section at a time.** While the newest section is not released, the check *hygiene* of a pull request refuses a
   further one. Wait for the release, then run the check again.
3. **Go through the checklist** for a release in the pull request template. The full test suite does not run on GitHub.
   Run `pnpm test:old-engine` ([docs/development.md](docs/development.md)) before the merge too: when it fails in the
   release run, only another commit helps.
4. **Merge it**, and then **merge no change of `.github/workflows/` until the release is out**: GitHub does not let a
   workflow make a release from a commit whose workflow files differ from those on `main`.
5. The workflow *Engine release* checks the section and runs the tests on that commit. It builds the engine of the
   newest release and runs `pnpm test:old-engine` with it: that engine must work on what the new one writes, or nobody
   could go back. Before the first release it takes the commit that `tools/release/old-engine.mjs` names, the newest
   engine that servers ran. A test that was skipped, or that had the same commit on both sides, stops the release. Then
   it builds the image for both platforms once, sends it to the registry without a name, and tries it by its digest:
   - with the command line of this checkout: the owner's flow, with a restart;
   - with the newest published command line: `foliwake docker install`, `page check` of a new project, `create`,
     `preview`, `publish`.
6. **Approve it.** The page of the run shows the notes. The waiting job names the number, the commit and the digest. To
   try the image first: `foliwake docker install try --image ghcr.io/foliwake/foliwake@sha256:…`.
7. **What happens then**, in this order: the tag, `:1.2.3`, the attestation, the release page with its notes and
   `releases.json`, `:1.2`, `:latest`. For a short time the page is there and `:latest` is still the old image; `:1.2.3`
   works by then.

To check an image: `gh attestation verify oci://ghcr.io/foliwake/foliwake:1.2.3 --repo foliwake/foliwake`.

## Change your mind

- **Before the approval**: correct the section, or take it out, in another pull request. Then **reject** the waiting
  run: runs wait for each other, so the next one starts only when this one has ended. The old run publishes nothing that
  `main` does not ask for any more.
- **After the tag**: finish the release. To take something back, release the next number.
- **After the release** the notes may be edited on GitHub. Leave its files, its tag and its images alone.

## A release that stopped {#stopped}

**One run releases one number.** Open that run and choose **Re-run failed jobs**. What the other jobs found, built and
tested stays with the run, so the image is the one that was approved. The job asks for the approval again, looks at each
step at what is there, does what is missing, and stops at what is different.

**Never choose "Re-run all jobs" once the tag exists.** GitHub then forgets what the run had, and the number is lost: no
run takes over a tag that exists. Before the tag it is harmless; it builds and tests a new image.

GitHub runs jobs again for 30 days, 50 times at most. The built image is kept for 3 days: if the job `candidate` has not
sent it by then, run all jobs again. There is no tag yet at that point.

| The run says | Do this |
| --- | --- |
| no required reviewer | The [set-up](#setup) is missing. Then run the failed jobs again. |
| … is not released yet | Finish the release before, or [give it up](#give-up). Then run the failed jobs again. |
| the tag … exists already | Go to the run that it names. If that cannot go on, [give the number up](#give-up). |
| … is not the one of this run, or exists without a tag | Somebody made it. Find out why, and use the next number. |
| … which is no release | Somebody moved the name. Lead it back, then run the failed jobs again. |
| GitHub's latest release is another one | Mark the release as the latest on its page, then run the failed jobs again. |
| status 403 or 404 for `git/refs` or `releases` | See below. |

The last one probably means that workflow files on `main` have changed since the commit of the release. Undo that change
on `main`, run the failed jobs again, and then bring the change back.

### Give a number up {#give-up}

When the run cannot go on and **its release page is not published**: in one pull request, add the next number with all
the notes, and leave the old one without them, as

```md
## 1.2.3 (not released)

Its run could not be continued. The changes are in 1.2.4.
```

Nothing of the old number is moved or deleted: a tag or an image that it has stays, no server is told of it, and its run
publishes nothing any more.

When the page **is** published, the number is released, even if `:1.2` or `:latest` were not moved. The next release
moves both, also when it begins another line: after 1.2.3, the release of 1.3.0 leads `:1.2` to 1.2.3.

## What only the first real release can prove {#unproven}

The tests run the script against a registry and a GitHub of their own. A pull request that touches the image builds it
the way a release does. Each merge to `main` sends an image and moves a name with the same script. Nothing before the
first release shows:

- that the environment holds the job back, and that a job which is run again keeps what the others handed on and asks
  for the approval again;
- that the workflow's own token may make the tag under your tag rules, and the release under immutability;
- that both trials work on GitHub's computers with an image that has only a digest;
- the attestation, and `gh attestation verify` of the published image;
- the public address of `releases.json`, and what a server makes of it.

Look at each of them at the first release, before you announce it.

## After a release

1. In foliwake-js: try and pin the new engine, and release the command line if it needs something of it.
2. Look at the release page, and at the dashboard of a server that runs **an older engine**: within a day it names the
   release. One that was updated already says that there is no newer one.
