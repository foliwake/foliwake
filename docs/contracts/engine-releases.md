# The list of engine releases (`releases.json`)

Every release of the engine on GitHub has a file `releases.json`. A server reads the one of the newest release, at
`https://github.com/foliwake/foliwake/releases/latest/download/releases.json`, to tell its owner about newer engines
([Versions and updates](../../website/guide/versions-and-updates.md)). The reader is `src/engine-updates/feed.ts`.
The writer is `tools/release/feed.mjs`: the sections of `CHANGELOG.md` with the commits of the tags, without the numbers
that were given up. There is no release yet, so there is no such file.

```json
{
  "version": 1,
  "releases": [
    {
      "number": "1.2.3",
      "date": "2027-01-12",
      "position": 1234,
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "security": false,
      "breaking": true,
      "notes": "https://github.com/foliwake/foliwake/releases/tag/v1.2.3"
    }
  ],
  "latestSecurity": null,
  "complete": true
}
```

| Field | Meaning |
| --- | --- |
| `version` | `1`. A reader refuses any other number; a new optional field keeps it. |
| `releases` | At least one, the newest first. Each has a higher `number` and a higher `position` than the next one. |
| `number` | Three numbers without a prefix. Prereleases are not in the list. |
| `date` | The day of the release, UTC. |
| `position` | How many commits `main` has up to `commit`, first parents only. It alone says which engine is newer. |
| `security`, `breaking` | Whether the release has a security fix, and whether it can break something. |
| `notes` | Exactly the address above with this number. |
| `latestSecurity` | The newest release with a security fix of all there ever were, as an entry like those of the list; `null` when there was none. When the list has a release with `security`, it is the newest of those, with the same fields. Otherwise its number and position are lower than those of the whole list. |
| `complete` | `false` when older releases are left out of the list. A `latestSecurity` that is not in the list needs `false`. |

**Size.** The whole file has at most 64 KiB; readers stop there. The list holds the newest releases that fit (30 to
start with), never fewer facts: `latestSecurity` and `complete` keep what the shortened list no longer shows. Check the
size before the file is published.

**A reader uses the whole file or none of it.** One wrong field refuses all of it, and the reader keeps what it knew. A
right file replaces the one before, whatever it changes: a flag that is corrected simply counts, and so would a release
that is gone. Keeping the history right is the matter of whoever writes the file. A reader takes no more than 300 entries.
