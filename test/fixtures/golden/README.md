# Golden records and request traces

The sequence started at `15d6abd`, before the storage and record code moved into
`@foliwake/versioned-repository`. Tests compare against the checked-in files byte for byte.
Regenerate them only for an intentional change to the stored format or the sequence.

- `workspace/` contains frontend code and content from `9084a08` plus the lesson page.
- `records-15d6abd.json` lists every object by key, content type, size and SHA-256. It also preserves
  the exact text of every JSON record, including refs, releases and provenance.
- `request-traces-15d6abd.json` records each step's result, store requests and ordered ref requests.
- `timing-counters-15d6abd.json` records phases, counts and counters. Durations vary between runs.

## Prepared site settings

Both code releases now include `site_settings` with version 1, reader level 1 and the default config.
That adds 209 bytes to each canonical record and changes its SHA-256 code ID. The new IDs appear in
object keys, record references, step results and requests. Records that refer to an ID also get new digests.
Only `upload.created.bytes` changes in the timing reports. It increases by 209 in the phases and totals
that count the new code record during `init` and `code-prepare`.

To check the change, remove just that member from each code record and hash the remaining canonical bytes.
The hashes give the two previous IDs. Substitute those IDs back, recompute JSON sizes and digests and
sort the request multisets again. All 61 object entries, 22 JSON texts and nine steps then match the
previous baseline, including the order of ref requests. The tests compare the new output directly.

## Sequence and determinism

`test/compat/golden-sequence.js` runs on the memory store. It initializes the site, publishes four pages,
runs full and selected previews, publishes again, rolls back, prepares and promotes code, then invalidates.

A warm-up run loads modules that draw random bytes on import. The test process then supplies a fixed clock
through the publisher's `now` option, fixed Git dates and a counter-based `crypto.randomBytes` generator.
Independent object operations run concurrently, so traces keep the sorted multiset of exact `(op, key)`
requests and the ordered sequence of ref requests.

## Regeneration

Inspect all three diffs and rerun the tests with the update flag unset.

```bash
FOLIWAKE_UPDATE_GOLDENS=1 node tools/test-run.mjs \
  test/compat/golden-records.test.js test/compat/golden-timings.test.js
```

## Related fixtures

- `test/fixtures/compat-9084a08-before-cas/` holds objects written by `9084a08` with
  `tools/compat/make-fixture.mjs --sequence r3 --case before-cas`.
  `test/build/independent-consumer.test.js` reads its live chain and a page with the packed library only.
- `test/compat/reverse-read.test.js` uses an older built engine to read the golden sequence's output.
  Set `FOLIWAKE_OLD_ENGINE` to a built checkout of `9084a08`. Without it the test reports a skip.
