vcl 4.1;
# Local cache in front of the live origin. Generated from this
# template: the backend host and port and the purge token placeholders are substituted.
# Only the live origin is ever behind this cache; preview is never routed here.

import std;

probe origin_probe {
  # Any path that is not a page: 404 means origin and store are up. A store
  # outage gives 503 and a stopped origin refuses the connection: both "sick".
  .request = "GET /__cache-probe HTTP/1.1" "Host: live" "Connection: close";
  .expected_response = 404;
  .interval = 1s;
  .timeout = 2s;
  .window = 3;
  .threshold = 2;
}

backend origin {
  .host = "foliwake";
  .port = "8080";
  .probe = origin_probe;
  .connect_timeout = 2s;
  .first_byte_timeout = 10s;
}

# One address for each immutable asset (src/cdn/varnish-assets.ts).
sub asset_address {
  # `/news/_fw/media/…` is `/media/…`. A prefix longer than the origin takes is left as it is, for its 404.
  if (regsub(req.url, "^(?!(?:/media|/components|/scripts|/styles|/_dev|/code|/_preview|/references|/editor)/)((?:/[a-z0-9]++(?:[-_][a-z0-9]++)*+)*+/_[a-z0-9]++(?:[-_][a-z0-9]++)*+)(/(?:code|media)/[^?#].*+)$", "\1") !~ "^.{101}") {
    set req.url = regsub(req.url, "^(?!(?:/media|/components|/scripts|/styles|/_dev|/code|/_preview|/references|/editor)/)((?:/[a-z0-9]++(?:[-_][a-z0-9]++)*+)*+/_[a-z0-9]++(?:[-_][a-z0-9]++)*+)(/(?:code|media)/[^?#].*+)$", "\2");
  }
  # The query string of an asset is ignored by the origin. It is remembered for the answer.
  unset req.http.X-Asset-Query;
  if (req.url ~ "^/(?:code/cd_[0-9a-f]+/[^?#]+|media/[0-9a-f]{64}\.[a-z0-9]+)[?#]") {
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
}

sub vcl_recv {
  unset req.http.X-Asset-Query; # set by asset_address only

  # Cache invalidation: BAN with a shared token (purger adapter).
  if (req.method == "BAN") {
    if (req.http.X-Purge-Token != "example-purge-token-a") {
      return (synth(403, "Forbidden"));
    }
    # Query index: every non-immutable response
    # (HTML, index JSON, sitemap, negative 404s), queued by recovery.
    if (req.http.X-Ban-All-Mutable == "1") {
      ban("obj.http.X-Cache-Mutable == 1");
      return (synth(200, "Banned all mutable responses"));
    }
    if (req.http.X-Ban-All-Html == "1") {
      ban("obj.http.X-Cache-Html == 1");
      return (synth(200, "Banned all HTML"));
    }
    if (req.http.X-Ban-Path) {
      call asset_ban_path;
      ban("obj.http.X-Cache-Path == " + req.http.X-Ban-Path);
      if (req.http.X-Ban-Path == "/") {
        # `/index.plain.html` is the root page's body too (recorded as /index). Ban
        # expressions have no OR: a second ban. Over-evicting a real /index is harmless.
        ban("obj.http.X-Cache-Path == /index");
      }
      return (synth(200, "Banned path"));
    }
    return (synth(400, "Missing X-Ban-Path or X-Ban-All-Html"));
  }
  if (req.method != "GET" && req.method != "HEAD") {
    return (pass);
  }
  # One public site: host labels never create separate cache entries.
  set req.http.Host = "live";
  # Indexed files go to the origin, which sends a large one in parts only (one range with both ends, no-store).
  # Passed before the hash: a cacheable miss would drop Range and fetch the whole file, and a whole copy would then
  # answer anyone. Files that are only downloaded and videos are passed too: they may be of any size, and one would
  # push every page out. By extension, on any path, so asset prefixes and query strings are covered.
  if (req.url ~ "(?i)^[^?#]*\.(?:fwix|fwdl|mp4)([?#]|$)") {
    return (pass);
  }
  # Credentials or cookies are never served from or stored in the shared cache. Nor is the answer to an application
  # server that asks for the full version of a page with a signed grant (reader-access.md §7).
  if (req.http.Authorization || req.http.Cookie || req.http.X-Foliwake-Grant) {
    return (pass);
  }
  # An asset has one stored copy, whatever prefix or query string it was asked with.
  call asset_address;
  # A sitemap is the origin's to answer, every time: nothing kept from before may stand in for it.
  if (req.url ~ "^[^?#]+\.xml(?:[?#]|$)" && req.url !~ "^(?:/media|/components|/scripts|/styles|/_dev|/code|/_preview|/references|/editor)/") {
    return (pass);
  }
  # Stale objects are used only while the origin is unhealthy (stale-if-error);
  # a healthy origin is always asked once an object's TTL has expired.
  if (std.healthy(req.backend_hint)) {
    set req.grace = 0s;
  }
  return (hash);
}

sub vcl_backend_response {
  # A passed request keeps its Range. When that is not one range (several, reversed), Varnish would turn every
  # answer of the origin into a 503 "Invalid range header"; the origin has decided, so only a 206 or 416 is held to it.
  if (beresp.status != 206 && beresp.status != 416) {
    unset bereq.http.Range;
  }
  # The origin ignores query strings when it looks up a page, so every query
  # variant of a path is the same page: record the bare path for path BANs.
  set beresp.http.X-Cache-Path = regsub(bereq.url, "[?#].*$", "");
  # Plain body URLs depend on
  # their page: record the page's logical path, so its path BAN evicts the body too (200
  # and cached 404). `/index.plain.html` records `/index`; a BAN of `/` also bans `/index`.
  # The pattern is the origin's page-path pattern; code and media URLs are left as they are.
  if (beresp.http.X-Cache-Path !~ "^/(code|media)/") {
    set beresp.http.X-Cache-Path = regsub(beresp.http.X-Cache-Path, "^((?:/[a-z0-9]+(?:[-_][a-z0-9]+)*)+)\.plain\.html$", "\1");
  }
  if (beresp.http.Content-Type ~ "^text/html") {
    set beresp.http.X-Cache-Html = "1";
  }
  # Query index all-mutable scope: everything whose Cache-Control lacks the immutable directive.
  if (beresp.http.Cache-Control !~ "(^|[,[:space:]])immutable([,[:space:]]|$)") {
    set beresp.http.X-Cache-Mutable = "1";
  }
  # A page that depends on its reader (reader-access.md §5) is never stored either. Varnish remembers that for two
  # minutes, and asks for every reader at once: without it, readers of one address wait for each other. An answer that
  # may be stored again takes the place of this mark.
  if (beresp.status == 200 && beresp.http.Cache-Control == "private, no-store") {
    set beresp.uncacheable = true;
    set beresp.ttl = 120s;
    return (deliver);
  }
  if (beresp.http.Cache-Control ~ "(no-store|private)" || beresp.status >= 500) {
    set beresp.uncacheable = true;
    set beresp.ttl = 0s;
    return (deliver);
  }
  # Shared-cache lifetime and outage grace come from CDN-Cache-Control (RFC 9213);
  # browsers keep following Cache-Control.
  if (beresp.http.CDN-Cache-Control ~ "max-age=[0-9]+") {
    set beresp.ttl = std.duration(regsub(beresp.http.CDN-Cache-Control, ".*max-age=([0-9]+).*", "\1") + "s", 0s);
    if (beresp.http.CDN-Cache-Control ~ "stale-if-error=[0-9]+") {
      set beresp.grace = std.duration(regsub(beresp.http.CDN-Cache-Control, ".*stale-if-error=([0-9]+).*", "\1") + "s", 0s);
    } else {
      set beresp.grace = 0s;
    }
  }
  return (deliver);
}

sub vcl_deliver {
  call asset_cache_control;
  if (obj.hits > 0) {
    set resp.http.X-Cache = "HIT";
  } else {
    set resp.http.X-Cache = "MISS";
  }
  unset resp.http.X-Cache-Path;
  unset resp.http.X-Cache-Html;
  unset resp.http.X-Cache-Mutable;
  unset resp.http.CDN-Cache-Control;
}
