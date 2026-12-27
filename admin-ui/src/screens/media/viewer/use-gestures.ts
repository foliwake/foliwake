// The hand on the picture: drag to move, pinch or Ctrl and the wheel to zoom at the pointer, the wheel to move, a double
// click between the whole picture and its real size.
import { useEffect, useRef, type PointerEvent, type RefObject } from 'react';

import { type Frame, type Point, type View, FIT, isFit, longSide, moved, resized, zoomed } from './view-math';

export type ChangeView = (change: (view: View, frame: Frame) => View) => void;

/** How much one pixel of the wheel zooms. A trackpad sends small steps, a mouse large ones. */
const WHEEL_ZOOM = 0.01;
const WHEEL_STEP_MAX = 40;
const LINE = 16;

/** A point of the screen, counted from the middle of the element. */
function fromMiddle(element: HTMLElement, { clientX, clientY }: { clientX: number; clientY: number }): Point {
  const box = element.getBoundingClientRect();
  return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 };
}

const middleOf = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point): number => Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));

function useWheel(ref: RefObject<HTMLElement | null>, change: ChangeView) {
  const latest = useRef(change);
  latest.current = change;
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault(); // else a pinch on a trackpad zooms the whole page
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE : 1;
      const at = fromMiddle(element, event);
      if (!event.ctrlKey && !event.metaKey) {
        const by = { x: -event.deltaX * unit, y: -event.deltaY * unit };
        return latest.current((view, frame) => moved(view, frame, by));
      }
      const step = Math.max(-WHEEL_STEP_MAX, Math.min(WHEEL_STEP_MAX, event.deltaY * unit));
      latest.current((view, frame) => zoomed(view, frame, Math.exp(-step * WHEEL_ZOOM), at));
    };
    // React listens passively, and could not keep the page from zooming.
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [ref]);
}

export function useGestures(ref: RefObject<HTMLElement | null>, change: ChangeView) {
  const fingers = useRef(new Map<number, Point>());
  useWheel(ref, change);

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    fingers.current.set(event.pointerId, fromMiddle(event.currentTarget, event));
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const before = fingers.current.get(event.pointerId);
    if (before === undefined) return;
    const now = fromMiddle(event.currentTarget, event);
    const other = [...fingers.current].find(([id]) => id !== event.pointerId)?.[1];
    fingers.current.set(event.pointerId, now);
    if (other === undefined) {
      return change((view, frame) => moved(view, frame, { x: now.x - before.x, y: now.y - before.y }));
    }
    const [from, to] = [middleOf(before, other), middleOf(now, other)];
    const factor = distance(now, other) / distance(before, other);
    change((view, frame) => {
      const larger = zoomed(view, frame, factor, from);
      return moved(larger, frame, { x: to.x - from.x, y: to.y - from.y });
    });
  };
  const onPointerUp = (event: PointerEvent<HTMLElement>) => void fingers.current.delete(event.pointerId);
  const onDoubleClick = (event: React.MouseEvent<HTMLElement>) => {
    const at = fromMiddle(event.currentTarget, event);
    change((view, frame) => (isFit(view, frame) ? resized(view, frame, longSide(frame.picture), at) : FIT));
  };
  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp, onDoubleClick };
}
