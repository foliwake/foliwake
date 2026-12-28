// Draws one model into an element, and turns it. It draws when something changed and never by itself: a model that
// nobody turns costs nothing.
import { NeutralToneMapping, PerspectiveCamera, WebGLRenderer } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import type { LoadedScene } from './load-scene';
import { ModelProblem } from './problem';
import { releaseModel } from './release';
import { studioFor } from './studio';
import { type ModelView, aroundOf, isViewFor, wholeView } from './view';

const FIELD_OF_VIEW = 32;
/** More is not seen, and costs four times as much. */
const PIXEL_RATIO_MAX = 2;
/** Of the ball around the model. */
const NEAREST = 0.05;
const FARTHEST = 12;

export interface Stage {
  /** Radians, as the model turns for whoever looks: to the right, and towards them. */
  turn: (right: number, down: number) => void;
  /** Above 1 is nearer. */
  zoom: (by: number) => void;
  reset: () => void;
  view: () => ModelView;
  /** Frees everything it holds; nothing may be called after it. */
  close: () => void;
}

export interface StageOptions {
  host: HTMLElement;
  loaded: LoadedScene;
  /** Where another version was looked at from; used when it shows this one too. */
  view: ModelView | null;
  /** The browser took the graphics card away. */
  onLost: () => void;
}

function rendererOn(canvas: HTMLCanvasElement): WebGLRenderer {
  const options: WebGLContextAttributes = { alpha: true, antialias: true };
  const context = canvas.getContext('webgl2', options);
  if (context === null) {
    throw new ModelProblem('This browser draws nothing in 3D here: WebGL 2 is switched off, or it has none.');
  }
  const renderer = new WebGLRenderer({ canvas, context, ...options });
  renderer.toneMapping = NeutralToneMapping;
  return renderer;
}

/** Runs `draw` once before the browser paints next, however often it is asked. */
function onNextFrame(draw: () => void) {
  let frame = 0;
  const ask = () => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  };
  return { ask, cancel: () => cancelAnimationFrame(frame) };
}

/** Keeps what the camera sees between a plane before the model and one behind it, wherever the camera went. */
function fitDepth(camera: PerspectiveCamera, controls: OrbitControls, radius: number): void {
  const distance = controls.getDistance();
  camera.near = Math.max(distance - radius * 4, distance * 0.01, radius * 0.001);
  camera.far = distance + radius * 8;
  camera.updateProjectionMatrix();
}

function sizeTo(host: HTMLElement, renderer: WebGLRenderer, camera: PerspectiveCamera): void {
  const width = Math.max(1, host.clientWidth);
  const height = Math.max(1, host.clientHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, PIXEL_RATIO_MAX));
  renderer.setSize(width, height);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

function controlsFor(camera: PerspectiveCamera, canvas: HTMLCanvasElement, radius: number): OrbitControls {
  const controls = new OrbitControls(camera, canvas);
  controls.minDistance = radius * NEAREST;
  controls.maxDistance = radius * FARTHEST;
  return controls;
}

/** Listens until `signal` is aborted. */
function onLostContext(canvas: HTMLCanvasElement, onLost: () => void, signal: AbortSignal): void {
  const lost = (event: Event) => {
    event.preventDefault();
    onLost();
  };
  canvas.addEventListener('webglcontextlost', lost, { signal });
}

export function openStage({ host, loaded: { scene: model, box }, view, onLost }: StageOptions): Stage {
  const canvas = document.createElement('canvas');
  // Out of the flow: its size follows that of the host, and must not hold the host at the size it had.
  canvas.style.position = 'absolute';
  canvas.style.inset = '0';
  const renderer = rendererOn(canvas);
  const camera = new PerspectiveCamera(FIELD_OF_VIEW);
  const around = aroundOf(box);
  host.append(canvas);
  sizeTo(host, renderer, camera);
  const studio = studioFor(renderer, camera, box);
  studio.scene.add(model);
  const controls = controlsFor(camera, canvas, around.radius);
  const { ask, cancel } = onNextFrame(() => {
    fitDepth(camera, controls, around.radius);
    renderer.render(studio.scene, camera);
  });
  const lookFrom = ({ position, target }: ModelView) => {
    camera.position.copy(position);
    controls.target.copy(target);
    controls.update();
    ask();
  };
  const listening = new AbortController();
  onLostContext(canvas, onLost, listening.signal);
  controls.addEventListener('change', ask);
  const resized = new ResizeObserver(() => {
    sizeTo(host, renderer, camera);
    ask();
  });
  resized.observe(host);
  lookFrom(view !== null && isViewFor(view, around) ? view : wholeView(box, camera));
  return {
    turn: (right, down) => {
      controls.rotateLeft(-right);
      controls.rotateUp(down);
    },
    zoom: (by) => controls.dollyIn(1 / by),
    reset: () => lookFrom(wholeView(box, camera)),
    view: () => ({ around, position: camera.position.clone(), target: controls.target.clone() }),
    close: () => {
      cancel();
      listening.abort();
      resized.disconnect();
      controls.dispose();
      releaseModel(model);
      studio.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
