// The controls under a model, and its keys: both do the same.
import { Maximize, Minus, Plus, X } from 'lucide-react';
import type { KeyboardEvent, ReactNode } from 'react';

import type { ModelControls } from './stage';

import { Button } from '@/components/ui/button';

/** Radians of one press of an arrow. */
const TURN = Math.PI / 12;
const ZOOM = 1.25;

const KEYS: Readonly<Record<string, (model: ModelControls) => void>> = {
  ArrowLeft: (model) => model.turn(-TURN, 0),
  ArrowRight: (model) => model.turn(TURN, 0),
  ArrowUp: (model) => model.turn(0, -TURN),
  ArrowDown: (model) => model.turn(0, TURN),
  '+': (model) => model.zoom(ZOOM),
  '=': (model) => model.zoom(ZOOM),
  '-': (model) => model.zoom(1 / ZOOM),
  '0': (model) => model.reset(),
};

/** Runs what a key means; keys with Ctrl, Alt or Cmd are the browser's. */
export function onModelKey(event: KeyboardEvent<HTMLElement>, model: ModelControls): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const run = KEYS[event.key];
  if (run === undefined) return;
  event.preventDefault();
  run(model);
}

interface IconButtonProps {
  label: string;
  onClick: () => void;
  children: ReactNode;
}

function IconButton({ label, onClick, children }: IconButtonProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="pointer-coarse:size-11"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

export function ModelBar({ model, onClose }: { model: ModelControls; onClose: () => void }) {
  return (
    <div role="group" aria-label="The model" className="flex flex-wrap items-center gap-1">
      <IconButton label="Zoom out" onClick={() => model.zoom(1 / ZOOM)}>
        <Minus aria-hidden="true" />
      </IconButton>
      <IconButton label="Zoom in" onClick={() => model.zoom(ZOOM)}>
        <Plus aria-hidden="true" />
      </IconButton>
      <Button type="button" variant="ghost" className="pointer-coarse:h-11" onClick={model.reset}>
        <Maximize aria-hidden="true" />
        Reset view
      </Button>
      <Button type="button" variant="ghost" className="ml-auto pointer-coarse:h-11" onClick={onClose}>
        <X aria-hidden="true" />
        <span>
          Close<span className="max-sm:sr-only"> the model</span>
        </span>
      </Button>
    </div>
  );
}
