// All that the Media screen reads of a site, and one way to read it again: the list, how many files it has, the
// folders, the tags, the trash and the files on no page belong together, so no answer is left behind that others are told by.
import { useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaOrder } from '../../api/media-types';
import { useFolders } from './use-folders';
import { type MediaFilter, useMediaList, useMediaRights, useMediaTags, useTrashCount } from './use-media';
import { useNoPage, useWhenPagesChange } from './use-no-page';

export function useMediaData(core: CoreClient, site: string, filter: MediaFilter, order: MediaOrder) {
  const [version, setVersion] = useState(0);
  /** Another number after each preview or publication: where an item stands is another question then. */
  const [pages, setPages] = useState(0);
  const listed = useMediaList(core, site, filter, order);
  const tags = useMediaTags(core, site, version);
  const folders = useFolders(core, site, version, filter.folder);
  const inTrash = useTrashCount(core, site, version);
  const rights = useMediaRights(core, site);
  const isNoPageAsked = filter.onNoPage && !rights.isAsking && rights.maySeePages !== false;
  const onNoPage = useNoPage(core, site, filter, isNoPageAsked, version);

  const readAll = () => {
    setVersion((n) => n + 1);
    void listed.refresh();
  };
  useWhenPagesChange(site, () => {
    setPages((n) => n + 1);
    readAll();
  });

  const { list, answered, failure, isLoading } = listed;
  /** How many files the selection has, on a page or not; null while that is not known. */
  const files = failure === null && !isLoading && answered === filter ? (list?.total ?? null) : null;
  return { ...listed, tags, folders, inTrash, rights, onNoPage, pages, files, readAll };
}
