// The part of both Varnish configurations that keeps slices of large indexed files (releases-delivery.md §8.6.9) in a
// storage of their own, so that reading through a large file pushes no page out. It is rendered only when that
// storage is named; without it both configurations are, to the byte, what they are without this file.
//
// Varnish hands objects to its storages in turn unless each is told its own, so with a second storage every stored
// object names one. What is passed or lives for a few seconds stays in Varnish's Transient storage either way. This
// holds for a Varnish that was started with these rules: one that ran others before has pages among the slices, and a
// reload moves nothing.
import { SLICE_ADDRESS_PATTERN } from '@foliwake/origin/asset-urls';

import { PREFIXED_ASSET, PREFIX_IS_TAKEN } from './varnish-assets.js';

/** What Varnish calls the first storage that was given no name: that of the pages (`-s malloc,256M`). */
const PAGE_STORAGE = 's0';

const STORAGE_NAME = /^[a-z][a-z0-9_]{0,30}$/;
const NAME_VARNISH_GIVES = /^s\d+$/;

// An address below an indexed file that is not a slice has no answer worth keeping.
const BELOW_INDEXED_FILE = '(?i)^/media/[^/?#]+\\.fwix/';
const INDEXED_FILE = '^/media/[0-9a-f]{64}\\.fwix$';

/** `name`, when it can name a storage for slices alone; a TypeError otherwise. */
export function checkedSliceStorage(name: string): string {
  if (STORAGE_NAME.test(name) && !NAME_VARNISH_GIVES.test(name)) return name;
  const rule = 'a lower-case name such as slices, as in varnishd -s slices=malloc,256M, and not s0, s1, …';
  throw new TypeError(`the storage of slices must be ${rule}; got ${JSON.stringify(name)}`);
}

const rulesFor = (storage: string): string => `
# Slices of large indexed files, in the storage "${storage}" (src/cdn/varnish-slices.ts).
sub slice_address {
  # Called after asset_address. Another spelling or a query string names no slice: never looked up, never stored.
  if (req.url ~ "${BELOW_INDEXED_FILE}" && req.url !~ "${SLICE_ADDRESS_PATTERN}") {
    return (pass);
  }
}

sub slice_storage {
  # Every object names its storage: Varnish would otherwise put pages and slices into both in turn.
  set beresp.storage = storage.${PAGE_STORAGE};
  if (bereq.url ~ "${SLICE_ADDRESS_PATTERN}") {
    # Only a slice is kept here, so an answer from before slices were turned on is not found afterwards.
    if (beresp.status != 200) {
      set beresp.uncacheable = true;
      set beresp.ttl = 0s;
      return (deliver);
    }
    set beresp.storage = storage.${storage};
  }
}

sub slice_mark {
  # Names the storage that the running rules keep slices in: ask one slice address before turning slices on.
  if (req.url ~ "${SLICE_ADDRESS_PATTERN}") {
    set resp.http.X-Cache-Slices = "${storage}";
  }
  # A request that was passed early still has its asset prefix.
  if (${PREFIX_IS_TAKEN}) {
    if (regsub(req.url, "${PREFIXED_ASSET}", "\\2") ~ "${SLICE_ADDRESS_PATTERN}") {
      set resp.http.X-Cache-Slices = "${storage}";
    }
  }
}`;

// `scope`: the part of a ban expression that keeps it to the site whose token was sent.
const banBy = (scope: string): string => `    # Every slice of one indexed file, named by the address of the file.
    if (req.http.X-Ban-File) {
      if (req.http.X-Ban-File !~ "${INDEXED_FILE}") {
        return (synth(400, "Invalid X-Ban-File"));
      }
      ban("${scope}obj.http.X-Cache-Path ~ ^" + regsub(req.http.X-Ban-File, "\\.fwix$", "[.]fwix/slice/"));
      return (synth(200, "Banned the slices of one file"));
    }`;

const slots = (storage: string, scope: string): Record<string, string> => ({
  SLICE_RULES: rulesFor(storage),
  SLICE_BAN: banBy(scope),
  SLICE_ADDRESS: '  call slice_address;',
  SLICE_STORAGE: '  call slice_storage;',
  SLICE_MARK: '  call slice_mark;',
});

/**
 * `template` with the rules for slices in their places, each a line of its own, or with those lines taken out when
 * `storage` is null.
 */
export function withSliceRules(template: string, storage: string | null, scope = ''): string {
  const rules = storage === null ? null : slots(checkedSliceStorage(storage), scope);
  return template.replace(/^@(SLICE_[A-Z]+)@\n/gm, (_line, slot: string) => (rules ? `${rules[slot]}\n` : ''));
}
