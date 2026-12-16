// The part of both Varnish configurations that gives an immutable asset one address, and so one stored copy.
//
// The origin answers `/code/…` and `/media/…` with the same file under any asset prefix and with any
// query string. Without this, each such address would be a copy of its own, and invented ones could fill the cache.
// Both the stored key and the request to the origin use the one address, so no request can decide what another gets.
import { RESERVED_PREFIXES } from '@foliwake/release-formats/constants';
import { ASSET_PREFIX_MAX_LENGTH, PREFIXED_ASSET_PATTERN } from '@foliwake/release-formats/delivery-paths';

// `unprefixedAssetPath` refuses a prefix under a reserved one; here a lookahead before the same expression does.
const NOT_RESERVED = `(?!(?:${RESERVED_PREFIXES.join('|')})/)`;
// Every repetition is made possessive (`+` to `++`). It matches the same addresses, because no part of the expression
// can give back what the next part needs, and Varnish then has no way back to remember: with a long address it would
// run out of regular expression stack and answer 503.
const WITHOUT_WAY_BACK = PREFIXED_ASSET_PATTERN.replace(/[+*]/g, '$&+');
/** An asset under a prefix, as Varnish matches it: `\\1` is the prefix, `\\2` the address without it. */
export const PREFIXED_ASSET = WITHOUT_WAY_BACK.replace('^', `^${NOT_RESERVED}`);

/** The condition under which an address may lose its prefix: the prefix is no longer than the origin takes. */
export const PREFIX_IS_TAKEN = `regsub(req.url, "${PREFIXED_ASSET}", "\\1") !~ "^.{${ASSET_PREFIX_MAX_LENGTH + 1}}"`;

// The shapes the origin serves as immutable. Any other address keeps its query string.
const ASSET_WITH_QUERY = '^/(?:code/cd_[0-9a-f]+/[^?#]+|media/[0-9a-f]{64}\\.[a-z0-9]+)[?#]';

/**
 * The subroutines `asset_address` (called before the hash), `asset_ban_path` (called before a ban by path) and
 * `asset_cache_control` (called on delivery).
 */
export const ASSET_ADDRESS_VCL = `sub asset_address {
  # \`/news/_fw/media/…\` is \`/media/…\`. A prefix longer than the origin takes is left as it is, for its 404.
  if (${PREFIX_IS_TAKEN}) {
    set req.url = regsub(req.url, "${PREFIXED_ASSET}", "\\2");
  }
  # The query string of an asset is ignored by the origin. It is remembered for the answer.
  unset req.http.X-Asset-Query;
  if (req.url ~ "${ASSET_WITH_QUERY}") {
    set req.url = regsub(req.url, "[?#].*$", "");
    set req.http.X-Asset-Query = "1";
  }
}

sub asset_ban_path {
  # A copy is recorded under its one address, so a ban by another address of the asset means that one.
  set req.url = req.http.X-Ban-Path;
  call asset_address;
  set req.http.X-Ban-Path = req.url;
}

sub asset_cache_control {
  # A cache in front of this one keys by the address it was asked for: it must not keep a copy per query string.
  # The origin says the same when it is asked directly.
  if (req.http.X-Asset-Query && resp.http.Cache-Control ~ "immutable") {
    set resp.http.Cache-Control = regsub(resp.http.Cache-Control, "^public", "private");
  }
}`;
