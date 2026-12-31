// The part of both Varnish configurations that leaves every sitemap to the origin.
//
// The origin decides anew about each address that a sitemap can have and says `no-store`. An engine before that one let
// caches keep its sitemap, and a 404 at such an address. So these addresses are passed: no copy that is already there
// can answer, whichever engine it is from.
import { RESERVED_PREFIXES } from '@foliwake/release-formats/constants';

/** An address that ends in `.xml`, whatever its query string. */
export const XML_ADDRESS = '^[^?#]+\\.xml(?:[?#]|$)';
/** Code, media and the other addresses that no sitemap can have; asked once an asset has lost its prefix. */
export const NO_SITEMAP = `^(?:${RESERVED_PREFIXES.join('|')})/`;

export const SITEMAP_PASS_VCL = [
  "  # A sitemap is the origin's to answer, every time: nothing kept from before may stand in for it.",
  `  if (req.url ~ "${XML_ADDRESS}" && req.url !~ "${NO_SITEMAP}") {`,
  '    return (pass);',
  '  }',
].join('\n');
