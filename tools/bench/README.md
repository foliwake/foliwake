# Load-test bench

Measurement only. A bench installation of the standard Docker package on this computer, long
histories built through the engine's real write paths, timed as they are built, then measured.

## Safety

- One Compose project per run, `foliwake-bench-<run id>`, from `deploy/docker/compose.yaml` and its
  observability overlay, unchanged. The run's override only adds labels, environment variables the package
  leaves unset, and `restart: "no"`.
- Loopback ports only (default 18610 for the server, 18611 for Jaeger's UI); `up` refuses ports in use.
- Every container and volume carries `dev.foliwake.bench.run=<run id>`. `down` refuses to remove anything of
  the project that does not carry it. Nothing else on the machine is touched.
- The runner talks only to its own loopback origin.

## Run it

```sh
export PATH=$HOME/.nvm/versions/node/v22.23.4/bin:$PATH   # Node 22
node tools/bench/bench.mjs image                          # foliwake-bench:<commit> from this checkout
node tools/bench/bench.mjs up --profile small --image foliwake-bench:<commit> --seed <seed>
node tools/bench/bench.mjs build <run id>                 # resumable; --max-minutes, --pilot <ops>
node tools/bench/bench.mjs measure <run id>
node tools/bench/bench.mjs report <run id>                # results.json and report.md
node tools/bench/bench.mjs export <run id> --to <folder>  # copy results (never data or secrets)
node tools/bench/bench.mjs down <run id>
```

`run --profile small --image <ref> [--down]` does all of it in order. `--pilot <n>` builds `n` operations,
takes a checkpoint, restores it once and prints the estimate of the whole build.

## What a run holds (`tools/bench/out/<run id>/`, never committed)

- `run.json`: the manifest. Image ID and engine commit, generator revision, seed, profile hash, host, Docker,
  container limits, tracing settings, achieved workload, final snapshot checksum, cache state per scenario,
  limits.
- `plan.json`: every operation with its expected effects, written before anything runs.
- `series.jsonl`: one line per operation as it ends: steps and their times, depth, references, checks, flags.
- `phases.jsonl`: each step's phase table from its trace (span names and durations; the span count).
- `progress.log`: one line per operation, a summary per minute, checkpoints and estimates.
- `checkpoints/`: snapshots (data volume and project folder) with their manifests.
- `traces/`: full traces of a share of operations and of flagged ones (bounded).
- `measure.json`, `results.json`, `report.md`: raw scenario samples, their summaries, the report.
- `secrets/token`, `compose.env`: the bench owner's CLI token and the project's variables (mode 0600).

Results go to a private results repository later: `export` copies the manifest, plan, series, results and
report there. Nothing uploads by itself.

## The build

- The site is created as `foliwake create --create-site` does it: a project folder scaffolded by
  create-foliwake, its own Git repository, `sites.create` with a bundle of its commit.
- A content publish is what `foliwake preview` and `foliwake publish` do: `sources.push` of the whole
  project folder to the `cli-push` source (a sync), `channels.preview`, `channels.publish` of the chosen
  pages. A code release is a preview with the new commit's code, then `code.release`. Unpublish and full
  rollback are `channels.unpublish` and `channels.rollback`. Every call goes through `/api/rpc` with a token
  from the device sign-in.
- After each operation the planned effects are checked: live and preview references (advanced or not,
  generation, parent, kind, operation), a rollback's or code release's releases, and the touched pages on
  live (their revision marker, or 404). A mismatch stops the build and keeps the evidence in `evidence/`.
- A main step five times slower than its kind's running median is flagged; at each checkpoint a kind whose
  time grows faster than depth is flagged. The first five operations after a checkpoint or a restore are
  marked checkpoint-adjacent and left out of medians.
- Checkpoints: before the first operation, every `checkpoint.every` operations, at the profile's depths and
  at the end. Writers fenced (nothing queued or running, no delivery pending), service stopped, the data
  volume and the project folder archived, checksums and a chain walk with the image's own readers verified
  (depth and head size as planned), then the manifest published by rename. Depth checkpoints and the last
  are kept; the others rotate.
- Restart: a clean stop (time limit, signal, pilot) ends on a checkpoint. After any other stop the next
  `build` restores the last checkpoint, truncates the series to its offsets and continues from its index.

## Scenarios

- A: the same 10-page publish on each kept depth checkpoint, restored every time, interleaved across depths.
- C: each reserved key (head-only page and image, oldest-only and middle-only images, a never-published
  image, a preview-only page, an unpublished and a republished page, a plain page) after a process restart,
  its answer checked against the key's history.
- D: the same keys warm, 1,000 times each; closed-loop concurrency over a page mix; bursts of 100 requests
  for one key and for 100 distinct keys on a cold process.
- E: on each depth checkpoint, a cold request for the oldest-only image and for a never-published image.
  Docker's walk has no release limit, so the metric is its cost.

## Profiles and their limits

`small` (100 releases, 1,000 pages) and `medium` (1,000 releases, 1,500 pages). The `cli-push` source takes
at most 2,000 files and about 500 KB a push, so the head size and the media cardinality of the design's
profiles cannot be reached this way; `up` refuses a plan whose push would not fit, and the manifest records
what was achieved. The design's other limits of this first baseline are in `run.json` and in every report.
