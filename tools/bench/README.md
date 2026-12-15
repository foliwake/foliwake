# Load-test bench

Measurement only. A bench installation of the standard Docker package on this computer, long
histories built through the engine's real write paths, timed as they are built, then measured.

## Safety

- One Compose project per run, `foliwake-bench-<run id>`, from `deploy/docker/compose.yaml` and its
  observability overlay, unchanged. The run's override only adds labels, environment variables the package
  leaves unset, `restart: "no"` and a memory limit for Jaeger (1g).
- Docker and Compose run with a controlled environment: no inherited variable reaches them (an inherited
  `FOLIWAKE_BIND`, `FOLIWAKE_IMAGE`, `COMPOSE_*` or `DOCKER_*` is ignored), and only a local daemon (a unix
  socket) is used. Before anything starts, the resolved Compose configuration must name the pinned image,
  loopback ports and the run's labels.
- Loopback ports only (default 18610 for the server, 18611 for Jaeger's UI); `up` refuses ports in use and
  any existing container or volume of the project.
- Every container and volume carries `dev.foliwake.bench.run=<run id>`, and the run folder holds a marker.
  Every step that changes them (start, stop, snapshot, restore, teardown) first checks the marker, every
  label and that the service container mounts the run's data volume. `down` removes nothing else.
- Before the token is first sent, and after each start, the run's own running container is verified to publish
  the origin's port. It is inspected again before every operation, outside its measured time, and otherwise at
  most once a second: a replaced container is noticed by the first request after that second, and requests
  inside it can still reach the new listener. The token is a throwaway one of a disposable loopback
  installation. A run that was torn down is refused.
- The run folder is readable by its owner only; snapshots hold the installation's secrets and are 0600.
- One command at a time per run (build, measure, up, down): an operating-system lock on `run.lock`, released
  when the command ends, whatever the cause. It names no process or host.

## Run it

```sh
export PATH=$HOME/.nvm/versions/node/v22.23.4/bin:$PATH   # Node 22
node tools/bench/bench.mjs image                          # foliwake-bench:<commit> from this checkout
node tools/bench/bench.mjs up --profile small --image foliwake-bench:<commit> --seed <seed>
node tools/bench/bench.mjs build <run id>                 # resumable; --max-minutes, --pilot <ops>
node tools/bench/bench.mjs measure <run id>               # scenarios, then results.json and report.md
node tools/bench/bench.mjs report <run id>                # the summaries again, from the run's files
node tools/bench/bench.mjs export <run id> --to <folder>  # copy results (never data or secrets)
node tools/bench/bench.mjs down <run id>
```

`run --profile small --image <ref> [--down]` does all of it in order; `--down` tears down only after the build
finished and the scenarios passed. `--pilot <n>` builds `n` operations, takes a checkpoint, restores it once
and prints the estimate of the rest (time; disk item by item).

## What a run holds (`tools/bench/out/<run id>/`, never committed)

- `run.json`: the manifest. Image ID and engine commit, generator revision, seed, profile hash, host, Docker,
  container limits, tracing settings, achieved workload, final snapshot checksum, cache state per scenario,
  limits.
- `plan.json`: every operation with its expected effects, written before anything runs.
- `series.jsonl`: one line per operation as it ends: steps and their times, depth, references, checks, flags.
- `phases.jsonl`: each step's phase table from its trace (span names, durations and the engine's counters;
  the span count and the spans the engine dropped).
- `diagnostics.jsonl`: checkpoint times and estimates (never truncated on resume).
- `progress.log`: one line per operation, a summary per minute, checkpoints and estimates.
- `checkpoints/`: snapshots (data volume and project folder) with their manifests.
- `traces/`: full traces of a share of operations and of flagged ones (bounded).
- `measure.json`, `results.json`, `report.md`: raw scenario samples, their summaries, the report.
- `secrets/token`, `compose.env`: the bench owner's CLI token and the project's variables (mode 0600).

Results go to a private results repository later: `export` copies the manifest, plan, series, results and
report there. Nothing uploads by itself. `run.json`, `results.json` and `report.md` name the measurement they
describe (the SHA-256 of `measure.json`); `export` refuses a set that does not agree, and `report` repairs it.

## The build

- The site is created as `foliwake create --create-site` does it: a project folder scaffolded by
  create-foliwake, its own Git repository, `sites.create` with a bundle of its commit.
- A content publish is what `foliwake preview` and `foliwake publish` do: `sources.push` of the whole
  project folder to the `cli-push` source (a sync), `channels.preview`, `channels.publish` of the chosen
  pages. A code release is a preview with the new commit's code, then `code.release`. Unpublish and full
  rollback are `channels.unpublish` and `channels.rollback`. Every call goes through `/api/rpc` with a token
  from the device sign-in.
- After each operation the planned effects are checked: live (advanced by one or not at all, parent, kind,
  the operation that moved it, unchanged code unless a code release or a rollback), preview (advanced by one
  to the release the preview step built, or not at all), a rollback's or code release's releases, the
  touched pages on live (their revision marker, or 404) and a preview-only operation's pages on the preview
  host. The plan never asks for a rollback to a state equal to live (the engine answers that with a no-op).
  A mismatch stops the build and keeps the evidence in `evidence/`.
- A main step five times slower than its kind's running median is flagged; at each checkpoint a kind whose
  time grows faster than depth, and a sync, preview or publish phase that does, is flagged. The head publish
  is the last live release of every plan. The first five operations after a checkpoint or a restore are
  marked checkpoint-adjacent and left out of medians.
- Checkpoints: before the first operation, every `checkpoint.every` operations, at the profile's depths and
  at the end. Writers fenced (online: publisher operations terminal, recent core operations finished, nothing
  pending), service stopped, the data volume and the project folder archived, and the archive itself unpacked
  into a temporary volume and walked with the image's own readers: depth, head size, both references, and no
  stored unfinished writer in any database (all rows: core operations, delivery, publisher operations,
  invalidations). Then the manifest is published by rename. Depth checkpoints and the last are kept; the
  others rotate. There must be room for the snapshot first.
- Restart: a clean stop (time limit, signal, pilot) ends on a checkpoint. Recovery is decided offline under the
  run lock: after any other stop (including a missing or malformed state file) the last checkpoint is restored
  and the restored volume walked against its manifest before the service starts or any request carries the
  token; an interrupted `measure` is recovered the same way (it marks the installation dirty from its first
  restore until its verified final restore). The series is truncated to the checkpoint's offsets (a shorter
  one is refused), the estimate is checked again, and the build continues from its index. A build killed after
  its final checkpoint but before `run.json` was completed is completed from that checkpoint by `measure`.

## Scenarios

- A: the same 10-page publish on each kept depth checkpoint, restored every time, interleaved across depths,
  ten times; each probe is checked (live advanced by its publish, the ten pages at the probe revision). The
  probe is the first operation after a restore, on a cold process.
- C: each reserved key (head-only page and image, oldest-only and middle-only images, a never-published
  image, a preview-only page, an unpublished and a republished page, a plain page) after a process restart,
  its answer checked against the key's history.
- D: the same keys warm, 1,000 times each; closed-loop concurrency (1, 8, 64, 256 clients) and an open-loop
  run at a fixed rate over a warmed page mix, each page checked for its final revision; bursts of 100
  requests for one key and for 100 distinct keys on a cold process.
- E: on each depth checkpoint, a cold request for the oldest-only image and for a never-published image.
  Docker's walk has no release limit, so the metric is its cost. Memory is the container's (`docker stats`),
  not the process's resident size.

Every answer is checked against its key's history (an image must hash to the SHA-256 its `/media/` address
names; every reserved key must exist); a failed request, warm-up included, counts as wrong. Any wrong answer fails
`measure` after `measure.json` (the evidence) and its `results.json` and `report.md` are written.

## Profiles and their limits

`small` (100 releases, 1,000 pages), `issue-102` (150 releases, 700 pages; its media count is not matched) and
`medium` (1,000 releases, 1,500 pages). The `cli-push` source takes at most 2,000 files and about 500 KB a
push, so the head size and the media cardinality of the design's profiles cannot be reached this way; `up`
refuses a plan whose push would not fit after any of its operations, and the manifest records what was
achieved. The other limits of this first baseline are in `run.json`, in every report and in
`website/reference/limitations.md`.
