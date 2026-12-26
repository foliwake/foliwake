// A selected picture of the media catalog: what the release bound, and in a part of its own what the catalog says of it
// today. The two are never mixed: a picture that was moved or replaced since keeps here what the page was built with.
import type { ReactNode } from 'react';

import type { StorageGraph } from '../../api/storage-graph-types';
import { siteHash } from '../../routes';
import { type Card, picturesOf, storedOf, versionsOf } from './drawn-graph';
import { itemTitle, nowText, versionChange } from './graph-item-text';
import { problemTexts, sizeText } from './graph-text';
import { StateLine } from './GraphCard';
import { Part } from './GraphPart';
import { StoredFile } from './StoredFile';

import { linkClass, monoClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-muted-foreground text-xs">{name}</dt>
      <dd className="text-sm wrap-anywhere">{children}</dd>
    </div>
  );
}

const Mono = ({ children }: { children: ReactNode }) => (
  <span className={cn(monoClass, 'block select-all')}>{children}</span>
);

const releaseTitle = ({ change }: Card): string => (change === 'removed' ? 'In the version before' : 'In this release');

const MediaLink = ({ site, id }: { site: string; id: string }) => (
  <a className={linkClass} href={siteHash(site, 'media', id)}>
    Open in Media
  </a>
);

/** One of many pictures: everything that is said of it stands with its name. */
function OnePicture({ picture, graph }: { picture: Card; graph: StorageGraph }) {
  const { item, names } = picture.members[0]!;
  const texts = [
    ...problemTexts(picture, graph),
    versionChange(picture, graph),
    nowText(item!, graph.coverage.catalog?.state),
  ];
  return (
    <li className="grid gap-1 border-b py-2 text-sm last:border-0" data-picture={picture.id}>
      <span className="font-medium wrap-anywhere">
        {itemTitle(item!, names)} <span className="text-muted-foreground font-normal">version {item!.version}</span>
      </span>
      <StateLine card={picture} />
      {texts.map((text) => (text === null ? null : <p key={text}>{text}</p>))}
      {item!.now === undefined ? null : <MediaLink site={graph.site} id={item!.id} />}
      <ul>
        {storedOf(picture).map((node) => (
          <StoredFile key={node.id} node={node} removed={picture.change === 'removed'} />
        ))}
      </ul>
    </li>
  );
}

function ManyPictures({ card, graph }: { card: Card; graph: StorageGraph }) {
  return (
    <Part title={releaseTitle(card)}>
      <ul className="border-y" data-testid="items-bound">
        {picturesOf(card, graph).map((picture) => (
          <OnePicture key={picture.id} picture={picture} graph={graph} />
        ))}
      </ul>
    </Part>
  );
}

export function WhatWasBound({ card, graph }: { card: Card; graph: StorageGraph }) {
  const { item, names = [], nameCount = names.length } = card.members[0]!;
  if (item === undefined) return null;
  if (versionsOf(card).length > 1) return <ManyPictures card={card} graph={graph} />;
  const more = nameCount - names.length;
  return (
    <Part title={releaseTitle(card)}>
      <dl className="grid gap-1.5" data-testid="item-bound">
        {names.length === 0 ? null : (
          <Fact name="Written as">
            {names.map((reference) => (
              <Mono key={reference}>{reference}</Mono>
            ))}
            {more > 0 ? `and ${more} more` : null}
          </Fact>
        )}
        <Fact name="Item">
          <Mono>{item.id}</Mono>
        </Fact>
        <Fact name="Version">{`${item.version} · ${item.ext.toUpperCase()} · ${sizeText(item.bytes)}`}</Fact>
      </dl>
      <p className="text-muted-foreground text-xs">
        The records do not say which stored copies were made from this picture.
      </p>
    </Part>
  );
}

export function CatalogNow({ card, graph }: { card: Card; graph: StorageGraph }) {
  const { item } = card.members[0]!;
  if (item === undefined || versionsOf(card).length > 1) return null;
  return (
    <Part title="In the media catalog now">
      {item.now === undefined ? null : (
        <dl className="grid gap-1.5" data-testid="item-now">
          <Fact name="Title">{item.now.title}</Fact>
          <Fact name="Path">
            <Mono>{item.now.path}</Mono>
          </Fact>
        </dl>
      )}
      <p className="text-sm" data-testid="item-now-text">
        {nowText(item, graph.coverage.catalog?.state)}
      </p>
      {item.now === undefined ? null : (
        <p className="text-sm">
          <MediaLink site={graph.site} id={item.id} />
        </p>
      )}
    </Part>
  );
}
