// The file of a version as the viewer of its kind shows it. A viewer that breaks leaves a message in its place, and the
// rest of the details goes on working.
import { Component, type ReactNode, useMemo } from 'react';

import type { MediaItem, SizedVersion } from '../../../api/media-types';
import { useApp } from '../../../app-context';
import { spokenAlt } from '../alt-rows';
import { viewerOf } from './registry';
import { fileSource } from './source';

/** React catches what a component throws in a class only. */
class Unbroken extends Component<{ n: number; children: ReactNode }, { isBroken: boolean }> {
  state = { isBroken: false };

  static getDerivedStateFromError() {
    return { isBroken: true };
  }

  render() {
    if (!this.state.isBroken) return this.props.children;
    return (
      <p role="alert" className="text-destructive min-w-0 flex-1 text-sm">
        Version {this.props.n} cannot be shown here. Download it to look at it.
      </p>
    );
  }
}

interface ViewedProps {
  site: string;
  item: MediaItem;
  version: SizedVersion;
  as: 'Details' | 'Version';
  /** Opens the picture viewer with a version. */
  onLook: (n: number) => void;
}

export function Viewed({ site, item, version, as, onLook }: ViewedProps) {
  const { api } = useApp();
  const { id, title, alt, kind } = item;
  const { n } = version;
  // One source as long as it is of one version: a picture is not fetched again with every change of the words.
  const source = useMemo(() => fileSource(api, { site, item: id, version: n }), [api, site, id, n]);
  const View = viewerOf(kind)[as];
  return (
    <Unbroken key={`${id} ${n}`} n={n}>
      <View title={title} spoken={spokenAlt(alt, title)} version={version} source={source} onLook={() => onLook(n)} />
    </Unbroken>
  );
}
