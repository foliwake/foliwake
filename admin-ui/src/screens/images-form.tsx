// Settings › Images: who resizes the site's images (site setting `media`,
// src/media/resize.ts). Saved like the other site forms (useSiteForm: the
// whole entry, the draft's base revision, the server's validation). Choosing
// Foliwake removes `media.resize` and `media.cdnBase` from the entry (the
// default, as for existing sites); a `media.loading` written in the file is kept.
import type { RawSiteConfig, SiteView } from '../api/types';
import { ExternalChangeNotice, SaveRow } from '../components/save';
import { siteFieldErrors } from '../validation';
import { InlineSaved } from '../components/inline-saved';
import { useSiteForm } from './useSiteForm';

import { TextField } from '@/components/fields';
import { ICON } from '@/components/icons';
import { TitleIcon } from '@/components/title-icon';
import { Badge } from '@/components/ui/badge';
import { optionCardClass, panelClass, sectionIntroClass } from '@/lib/classes';

type Resize = 'engine' | 'cdn';

function withResize(raw: RawSiteConfig, resize: Resize, cdnBase: string): RawSiteConfig {
  const { media, ...rest } = raw;
  const loading = media?.loading === undefined ? {} : { loading: media.loading };
  if (resize === 'cdn') return { ...rest, media: { resize: 'cdn', cdnBase, ...loading } };
  return media?.loading === undefined ? rest : { ...rest, media: loading };
}

export function ImagesForm({ site }: { site: SiteView }) {
  const form = useSiteForm(site, 'Image settings', (p) => p === 'media' || p.startsWith('media.'), (raw) => siteFieldErrors(raw, 'media'));
  const { draft, setDraft, errors } = form;
  const resize: Resize = draft.media?.resize === 'cdn' ? 'cdn' : 'engine';
  const cdnBase = draft.media?.cdnBase ?? '';
  const choose = (next: Resize) => setDraft((d) => withResize(d, next, d.media?.cdnBase ?? ''));
  return (
    <form className={panelClass} onSubmit={(e) => void form.submit(e)} noValidate aria-label="Images" data-testid="media-images">
      {form.externalChange && form.outcome?.kind !== 'conflict' ? <ExternalChangeNotice onReread={form.reload} /> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2">
          <TitleIcon icon={ICON.media} />
          Images
        </h2>
        <Badge variant="neutral">{site.raw.media?.resize === 'cdn' ? 'Resized by a CDN' : 'Resized by Foliwake'}</Badge>
      </div>
      <p className={sectionIntroClass}>Who makes the smaller image widths. Foliwake always strips metadata and checks every image.</p>
      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Image widths</legend>
        <label className={optionCardClass}>
          <input
            type="radio"
            className="accent-primary mt-1 size-4"
            name="media-resize"
            value="engine"
            checked={resize === 'engine'}
            onChange={() => choose('engine')}
          />
          <span className="grid gap-0.5 [&_small]:text-muted-foreground [&_small]:text-xs">
            <strong className="text-sm font-medium">Resized by Foliwake (default)</strong>
            <small>The original width and the smaller of 480, 960 and 1600 px are stored with the published website (a GIF: the original only).</small>
          </span>
        </label>
        <label className={optionCardClass}>
          <input
            type="radio"
            className="accent-primary mt-1 size-4"
            name="media-resize"
            value="cdn"
            checked={resize === 'cdn'}
            onChange={() => choose('cdn')}
          />
          <span className="grid gap-0.5 [&_small]:text-muted-foreground [&_small]:text-xs">
            <strong className="text-sm font-medium">Resized by a CDN (Cloudflare Images)</strong>
            <small>Foliwake stores each image once, at its original width; live pages ask the CDN for the smaller widths. Preview pages use Foliwake’s own image.</small>
          </span>
        </label>
      </fieldset>
      {resize === 'cdn' ? (
        <>
          <TextField
            label="Media address"
            name="media.cdnBase"
            value={cdnBase}
            onChange={(value) => setDraft((d) => withResize(d, 'cdn', value.trim()))}
            mono
            required
            placeholder="https://media.example.com"
            error={errors['media.cdnBase']}
            help="The https host where Cloudflare Images serves this site’s published /media/ files (host only)."
          />
          <p className="text-muted-foreground text-xs" data-testid="media-quota">
            Cloudflare’s free plan includes 5,000 unique transformations a month; each image counts once per width it lists (one to four) and output format.
          </p>
        </>
      ) : null}
      <SaveRow
              outcome={form.outcome}
              busy={form.busy}
              onReload={form.reload}
              otherProblems={form.otherProblems}
              label="Save images"
              compact
              aside={<InlineSaved siteId={site.id} what="Image settings" after="Applies from the next preview." />}
            />
    </form>
  );
}
