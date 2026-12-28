// The file of a version as the viewer of its kind shows it. A viewer that breaks leaves a message in its place, and the
// rest of the details goes on working.
import { Component, type ReactNode, useMemo } from 'react';

import type { MediaItem, SizedVersion } from '../../../api/media-types';
import { useApp } from '../../../app-context';
import { spokenAlt } from '../alt-rows';
import { viewerOf } from './registry';
import { fileSource } from './source';

import { Button } from '@/components/ui/button';

/** React catches what a component throws in a class only. */
class Unbroken extends Component<{ n: number; children: ReactNode }, { isBroken: boolean }> {
  state = { isBroken: false };

  static getDerivedStateFromError() {
    return { isBroken: true };
  }

  render() {
    if (!this.state.isBroken) return this.props.children;
    return (
      <div role="alert" className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm">
        <span className="text-destructive">Version {this.props.n} cannot be shown here.</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="pointer-coarse:h-11"
          onClick={() => this.setState({ isBroken: false })}
        >
          Try again
        </Button>
      </div>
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
  const { n, bytes } = version;
  // One source as long as it is of one version: a picture is not fetched again with every change of the words.
  const source = useMemo(() => fileSource(api, { site, item: id, version: n, bytes }), [api, site, id, n, bytes]);
  const View = viewerOf(kind, version)[as];
  return (
    <Unbroken key={`${id} ${n}`} n={n}>
      <View
        item={id}
        title={title}
        spoken={spokenAlt(alt, title)}
        version={version}
        source={source}
        onLook={() => onLook(n)}
      />
    </Unbroken>
  );
}
