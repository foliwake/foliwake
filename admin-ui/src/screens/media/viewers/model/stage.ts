// Draws one model into an element, and turns it. It draws when something changed and never by itself: a model that
// nobody turns costs nothing.
import { NeutralToneMapping, PerspectiveCamera, WebGLRenderer } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import type { Held } from './held';
import type { LoadedScene } from './load-scene';
import { ModelProblem } from './problem';
import { studioFor } from './studio';
import { type ModelView, aroundOf, isViewFor, wholeView } from './view';

const FIELD_OF_VIEW = 32;
/** More is not seen, and costs four times as much. */
const PIXEL_RATIO_MAX = 2;
/** Of the ball around the model. */
const NEAREST = 0.05;
const FARTHEST = 12;

const LOST = 'The browser took the graphics memory away from it. Opening it again may help.';

export interface ModelControls {
  /** Radians, as the model turns for whoever looks: to the right, and towards them. */
  turn: (right: number, down: number) => void;
  /** Above 1 is nearer. */
  zoom: (by: number) => void;
  reset: () => void;
}

export interface Stage extends ModelControls {
  view: () => ModelView;
}

export interface StageOptions {
  host: HTMLElement;
  loaded: LoadedScene;
  /** Where another version was looked at from; used when it shows this one too. */
  view: ModelView | null;
  /** Gets everything that is taken here, at once. */
  held: Held;
  /** It cannot be drawn any longer. */
  onBroken: (reason: unknown) => void;
}

function rendererOn(canvas: HTMLCanvasElement, held: Held): WebGLRenderer {
  const options: WebGLContextAttributes = { alpha: true, antialias: true };
  const context = canvas.getContext('webgl2', options);
  if (context === null) {
    throw new ModelProblem('This browser draws nothing in 3D here: WebGL 2 is switched off, or it has none.');
  }
  held.add(() => context.getExtension('WEBGL_lose_context')?.loseContext());
  const renderer = new WebGLRenderer({ canvas, context, ...options });
  held.add(() => renderer.dispose());
  renderer.toneMapping = NeutralToneMapping;
  return renderer;
}

function canvasIn(host: HTMLElement, held: Held): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  // Out of the flow: its size follows that of the host, and must not hold the host at the size it had.
  canvas.style.position = 'absolute';
  canvas.style.inset = '0';
  host.append(canvas);
  held.add(() => canvas.remove());
  return canvas;
}

interface Drawing {
  /** Draws once before the browser paints next, however often it is asked. */
  ask: () => void;
  /** Draws at once. */
  now: () => void;
}

function drawingWith(draw: () => void, { held, onBroken }: Pick<StageOptions, 'held' | 'onBroken'>): Drawing {
  let frame = 0;
  held.add(() => cancelAnimationFrame(frame));
  const now = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    try {
      draw();
    } catch (error) {
      onBroken(error);
    }
  };
  const ask = () => {
    if (frame === 0) frame = requestAnimationFrame(now);
  };
  return { ask, now };
}

/** Keeps what the camera sees between a plane before the model and one behind it, wherever the camera went. */
function fitDepth(camera: PerspectiveCamera, controls: OrbitControls, radius: number): void {
  const distance = controls.getDistance();
  camera.near = Math.max(distance - radius * 4, distance * 0.01, radius * 0.001);
  camera.far = distance + radius * 8;
  camera.updateProjectionMatrix();
}

/**
 * `opened` is the shape of the picture the model was opened in, width by height. In a narrower one the camera takes in
 * more above and below, so what was seen from side to side still is.
 */
function sizeTo(host: HTMLElement, renderer: WebGLRenderer, camera: PerspectiveCamera, opened: number): void {
  const width = Math.max(1, host.clientWidth);
  const height = Math.max(1, host.clientHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, PIXEL_RATIO_MAX));
  renderer.setSize(width, height);
  camera.aspect = width / height;
  camera.zoom = Math.min(1, camera.aspect / opened);
  camera.updateProjectionMatrix();
}

function controlsFor(camera: PerspectiveCamera, canvas: HTMLCanvasElement, radius: number, held: Held): OrbitControls {
  const controls = new OrbitControls(camera, canvas);
  held.add(() => controls.dispose());
  controls.minDistance = radius * NEAREST;
  controls.maxDistance = radius * FARTHEST;
  return controls;
}

/** Until everything is given back: the context is then taken away on purpose. */
function onLostContext(canvas: HTMLCanvasElement, { held, onBroken }: Pick<StageOptions, 'held' | 'onBroken'>): void {
  const listening = new AbortController();
  held.add(() => listening.abort());
  const lost = () => onBroken(new ModelProblem(LOST));
  canvas.addEventListener('webglcontextlost', lost, { signal: listening.signal });
}

function onResize(host: HTMLElement, held: Held, tell: () => void): void {
  const watching = new ResizeObserver(tell);
  held.add(() => watching.disconnect());
  watching.observe(host);
}

export function openStage({ host, loaded: { scene: model, box }, view, held, onBroken }: StageOptions): Stage {
  const camera = new PerspectiveCamera(FIELD_OF_VIEW);
  const around = aroundOf(box);
  const canvas = canvasIn(host, held);
  const renderer = rendererOn(canvas, held);
  const opened = Math.max(1, host.clientWidth) / Math.max(1, host.clientHeight);
  sizeTo(host, renderer, camera, opened);
  const scene = studioFor(renderer, camera, box, held);
  scene.add(model);
  const controls = controlsFor(camera, canvas, around.radius, held);
  const whole = wholeView(box, camera);
  let hasNewSize = false;
  const draw = () => {
    // In here, so that a size the browser cannot give ends the model as a drawing that fails does.
    if (hasNewSize) sizeTo(host, renderer, camera, opened);
    hasNewSize = false;
    fitDepth(camera, controls, around.radius);
    renderer.render(scene, camera);
  };
  const { ask, now } = drawingWith(draw, { held, onBroken });
  const lookFrom = ({ position, target }: ModelView) => {
    camera.position.copy(position);
    controls.target.copy(target);
    controls.update();
    ask();
  };
  controls.addEventListener('change', ask);
  onResize(host, held, () => {
    hasNewSize = true;
    // A canvas of a new size is empty, and the browser paints right after this.
    now();
  });
  onLostContext(canvas, { held, onBroken });
  lookFrom(view !== null && isViewFor(view, around) ? view : whole);
  return {
    turn: (right, down) => {
      controls.rotateLeft(-right);
      controls.rotateUp(down);
    },
    zoom: (by) => controls.dollyIn(1 / by),
    // The view it was opened with: made for the size of now, it would not fit when that changes back.
    reset: () => lookFrom(whole),
    view: () => ({ around, position: camera.position.clone(), target: controls.target.clone() }),
  };
}
