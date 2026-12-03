// A content release record shaped like the publisher's, with a realistic amount in each entry: a title,
// a description, two components and two images.
import { createHash } from 'node:crypto';

const DESCRIPTION = 'Описание страницы примерно такой длины, какую автор пишет для поисковой выдачи и карточки.';

function hashOf(text) {
  return createHash('sha256').update(text).digest('hex');
}

function entryOf(index) {
  const hash = hashOf(String(index));
  return {
    page_id: `page-${index}`,
    body: `sha256:${hash}`,
    metadata: { title: `Страница номер ${index}`, description: DESCRIPTION, components: ['hero', 'lesson'], lang: 'ru' },
    media: [`media/${hash}.webp`, `media/${hashOf(hash)}.webp`],
    source_digest: `sha256:${hashOf(hash + hash)}`,
  };
}

export function contentReleaseBytes(count) {
  const entries = {};
  for (let index = 0; index < count; index++) entries[`/section-${index % 500}/page-${index}`] = entryOf(index);
  return Buffer.from(JSON.stringify({ schema: 'content-release/1', html_contract: 1, entries }));
}
