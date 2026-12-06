# Brand image sources

Full-resolution originals and vector sources, kept for future edits. They are **not** published: the docs site, the admin UI and the starters use reduced copies.

## Logo (since 2026-11-12)

The logo is a plant whose leaves are cream "paper pages" with green veins. The owner approved it on 2026-11-12; the vectors were traced (potrace) from the owner's image. Do not redraw the shapes or change the colours or the rounded corners.

| Source | What it is |
|---|---|
| `foliwake-icon.svg` | App icon: the plant on a deep-green rounded square (background `#0B603C`, leaves `#FDF7EC`, curl `#E8DDCA`, veins `#4BB138`, stem `#1F8C2E`). |
| `foliwake-icon-small.svg` | The icon simplified for 16 and 32 px: no veins, a bigger plant, a thicker stem. Used as the favicon. |
| `foliwake-mark-on-light.svg` | The plant without a background, coloured for light backgrounds (dark-green leaves). |
| `foliwake-mark-on-dark.svg` | The plant without a background, coloured for dark backgrounds (cream leaves). |
| `foliwake-wordmark.svg` | The "foliwake" wordmark, traced with potrace from `foliwake-logo-concept-v1.png` (the same lettering as before, not retyped), colour `#03452E` sampled from that image. |
| `foliwake-logo.svg` | The lockup: `foliwake-mark-on-light.svg` on the left, `foliwake-wordmark.svg` on the right, on the 2149×732 canvas of the concept image. Made by `build-lockup.py`. |
| `build-lockup.py` | Composes the lockup from the two SVGs above (plant 500 px high, 60 px gap, content centred). |
| `foliwake-logo-concept-v1.png` | 2149×732 PNG, 428 KB. The previous logo (two-tone leaf + wordmark); kept as the source of the wordmark. |

Published copies, made on 2026-11-12 with librsvg (`rsvg-convert`) and ImageMagick, metadata stripped:

| Published file | Made from |
|---|---|
| `website/public/brand/foliwake-logo.png` | `foliwake-logo.svg`, 960 px wide, 64-colour PNG8, 5.8 KB (docs header and home hero). |
| `admin-ui/src/assets/foliwake-mark-on-light.svg`, `admin-ui/src/assets/foliwake-mark-on-dark.svg`, `admin-ui/src/assets/foliwake-wordmark.svg` | Copies of the sources of the same names (admin sidebar and sign-in since 2026-11-12: the lockup is composed in the page so it follows the light and dark theme). |
| `packages/create-foliwake/starters/minimal/content/images/foliwake-logo.png` (repository foliwake/foliwake-js) | `foliwake-logo.svg`, 480 px wide, 64-colour PNG8, 2.4 KB (welcome page of created sites). |
| `admin-ui/src/assets/favicon.svg`, `website/public/favicon.svg` | Copies of `foliwake-icon-small.svg`. |
| `src/shared/favicon.ts` | `foliwake-icon-small.svg` inlined as a data: URI (engine sign-in and device-approval pages). |
| `website/public/favicon.ico` | 16, 32 and 48 px: 16 and 32 from `foliwake-icon-small.svg`, 48 from `foliwake-icon.svg`. |
| `admin-ui/src/assets/apple-touch-icon.png`, `website/public/apple-touch-icon.png` | `foliwake-icon.svg`, 180 px. |

```bash
# wordmark: crop the concept image, threshold at 3x, trace
magick foliwake-logo-concept-v1.png -background white -alpha remove -alpha off -crop 1385x310+672+244 +repage -colorspace gray -resize 300% -threshold 50% wordmark.pbm
potrace -s -t 4 -O 0.4 --flat -C '#03452E' -o foliwake-wordmark.svg wordmark.pbm
# lockup
python3 build-lockup.py foliwake-mark-on-light.svg foliwake-wordmark.svg foliwake-logo.svg
# published PNGs
rsvg-convert -w 960 foliwake-logo.svg | magick - -strip -colors 64 PNG8:../../website/public/brand/foliwake-logo.png
rsvg-convert -w 480 foliwake-logo.svg | magick - -strip -colors 64 PNG8:../../starters/minimal/content/images/foliwake-logo.png
# favicon.ico and the 180 px touch icon
rsvg-convert -w 16 foliwake-icon-small.svg -o 16.png; rsvg-convert -w 32 foliwake-icon-small.svg -o 32.png; rsvg-convert -w 48 foliwake-icon.svg -o 48.png
magick 16.png 32.png 48.png ../../website/public/favicon.ico
rsvg-convert -w 180 foliwake-icon.svg | magick - -strip ../../admin-ui/src/assets/apple-touch-icon.png
```

PNG8 keeps 1-bit transparency, as the previous copies did, so the edges are not anti-aliased against the page; the docs and admin backgrounds are white or near-white.

## Other images

`foliwake-salesman-90s.png` (1024×1536 PNG) was shown on the docs home page until 2026-11-17. It is no longer
published; the JPEG copy and its recipe are in the history of `website/public/brand/foliwake-salesman-90s.jpg`.

The concept logo and the salesman image were imported from an earlier docs worktree (see the commit history).
