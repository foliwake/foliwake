// Settings › Images: how public pictures are made. Originals stay with each content source; generated
// variants go to the site's publication bucket. «Images» (./images-form.tsx) edits who
// resizes them (site setting `media`); the other values describe the image
// pipeline (src/media) and are not settings.

import { useApp } from '../app-context';
import type { SiteView } from '../api/types';

import { ImagesForm } from './images-form';
import { siteHash } from '../routes';
import { pluginName } from './shared';

import { ICON } from '@/components/icons';

import { TitleIcon } from '@/components/title-icon';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { linkClass, monoClass, panelClass, reviewListClass, sectionIntroClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function PicturesInMedia({ siteId }: { siteId: string }) {
  return (
    <section className="mt-6 grid gap-1">
      <h2>Pictures in Media</h2>
      <p className={sectionIntroClass}>
        Pictures uploaded in <a className={linkClass} href={siteHash(siteId, 'media')}>Media</a> are kept as private
        originals. Pages still take their images from the content sources above.
      </p>
    </section>
  );
}

export function ImagesScreen({ site }: { site: SiteView }) {
  const { plugins } = useApp();
  const missing = [site.credentials.accessKey, site.credentials.secretKey].some((c) => c?.status === 'missing');
  const cdn = site.raw.media?.resize === 'cdn';
  return (
    <>
      <div
        className={cn(
          'bg-muted/50 mb-6 flex flex-col items-stretch gap-3 rounded-xl border p-4 sm:flex-row sm:items-center sm:justify-between',
          '[&>div]:flex [&>div]:items-center [&>div]:gap-3',
          '[&_small]:text-muted-foreground [&_small]:block [&_small]:text-xs [&_svg]:text-primary [&_svg]:size-5',
        )}
        aria-label="Image delivery flow"
      >
        <div>
          <ICON.media aria-hidden="true" />
          <span>
            <strong>Originals</strong>
            <small>With each content source</small>
          </span>
        </div>
        <span className="text-muted-foreground self-center sm:rotate-0" aria-hidden="true">
          →
        </span>
        <div>
          <ICON.processing aria-hidden="true" />
          <span>
            <strong>Foliwake</strong>
            <small>Validate & generate variants</small>
          </span>
        </div>
        <span className="text-muted-foreground self-center sm:rotate-0" aria-hidden="true">
          →
        </span>
        <div>
          <ICON.storage aria-hidden="true" />
          <span>
            <strong>Published media</strong>
            <small>{site.raw.storage.bucket}</small>
          </span>
        </div>
      </div>
      <div className="grid gap-4">
        <div className="grid gap-4">
          <ImagesForm site={site} />
          <section className={panelClass}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="flex items-center gap-2">
                <TitleIcon icon={ICON.media} />
                Original images
              </h2>
              <Badge variant="good">Per source</Badge>
            </div>
            <p className={sectionIntroClass}>
              Image references resolve within the source that owns the page; equal file names in different sources never collide.
            </p>
            <dl className={reviewListClass}>
              {site.sources.map((s) => (
                <div key={s.id}>
                  <dt>{s.displayName}</dt>
                  <dd>
                    {pluginName(plugins, s.plugin)} · <code>{site.resolved.sources?.[s.id] ?? s.owns.join(' ')}</code>
                  </dd>
                </div>
              ))}
            </dl>
            <div className="flex flex-wrap items-center gap-2">
              <a href={siteHash(site.id, 'sources')} className={buttonVariants({ variant: 'outline' })}>
                Manage content sources
              </a>
            </div>
          </section>
          <section className={panelClass}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2>Image processing</h2>
              <Badge variant="neutral">Current defaults</Badge>
            </div>
            <p className={sectionIntroClass}>These describe the image pipeline. They are read-only.</p>
            <dl className={cn(reviewListClass, '[&_small]:text-muted-foreground [&_small]:block [&_small]:text-xs')}>
              <div>
                <dt>Input formats</dt>
                <dd>JPEG, PNG, WebP, AVIF and GIF</dd>
              </div>
              <div>
                <dt>Responsive widths</dt>
                <dd>
                  480, 960, 1600 px + source width
                  <small>{cdn ? 'Made by the CDN from the one stored image, on live pages only.' : 'Only widths below the source size. Never upscale.'}</small>
                </dd>
              </div>
              <div>
                <dt>File & decoding limits</dt>
                <dd>20 MiB per file · 40 million decoded pixels</dd>
              </div>
              <div>
                <dt>Output</dt>
                <dd>
                  Re-encoded in the source format<small>Orientation applied; embedded metadata stripped. Untouched originals are not served.</small>
                </dd>
              </div>
              <div>
                <dt>GIF</dt>
                <dd>One re-encoded variant at the original size</dd>
              </div>
              <div>
                <dt>Alt text</dt>
                <dd>
                  Preserved from the image’s use in content<small>Empty alt is allowed for decorative images; describe meaningful images.</small>
                </dd>
              </div>
              <div>
                <dt>SVG, video & audio</dt>
                <dd>Outside the current image pipeline</dd>
              </div>
            </dl>
          </section>
          <section className={panelClass}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="flex items-center gap-2">
                <TitleIcon icon={ICON.storage} />
                Published media
              </h2>
              <Badge variant="neutral">Uses site storage</Badge>
            </div>
            <p className={sectionIntroClass}>Generated variants are copied into this site’s publication storage and served through its origin / CDN.</p>
            <dl className={reviewListClass}>
              <div>
                <dt>Endpoint</dt>
                <dd className={monoClass}>{site.raw.storage.endpoint}</dd>
              </div>
              <div>
                <dt>Bucket</dt>
                <dd className={monoClass}>{site.raw.storage.bucket}</dd>
              </div>
              <div>
                <dt>Access</dt>
                <dd>Preview media is served only by the preview listener, which asks for the preview password when `foliwake serve` runs with the preview password variable set. Live serves published media only.</dd>
              </div>
            </dl>
            <div className="flex flex-wrap items-center gap-2">
              <a className={buttonVariants({ variant: 'outline' })} href={siteHash(site.id, 'settings', 'storage')}>
                Open storage settings
              </a>
              {missing ? <Badge variant="warning">Credentials need attention</Badge> : <Badge variant="neutral">Configured; not verified</Badge>}
            </div>
          </section>
        </div>
      </div>
      <PicturesInMedia siteId={site.id} />
    </>
  );
}
