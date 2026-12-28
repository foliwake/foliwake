// A model file made visible. This module brings the 3D library with it: it is loaded when somebody asks to look at a
// model, never with the dashboard (../model.tsx).
import { checkedModel } from './check';
import { contentsOf } from './contents';
import { Held } from './held';
import { type LoadedScene, loadScene } from './load-scene';
import { DAMAGED, ModelProblem } from './problem';
import { releaseModel } from './release';
import { type Stage, type StageOptions, openStage } from './stage';
import { contentsText } from './words';

export interface ShownModel extends Stage {
  /** What is in it, in words. */
  contents: string;
  /** Frees everything it holds; nothing else may be called after it. */
  close: () => void;
}

export interface ShowOptions extends Pick<StageOptions, 'host' | 'view'> {
  file: Uint8Array;
  signal: AbortSignal;
  /** It cannot be shown any longer, for a reason in words. */
  onBroken: (problem: ModelProblem) => void;
}

/** What others throw is for the console; a person reads what it means. */
const problemOf = (cause: unknown, meaning: string): ModelProblem =>
  cause instanceof ModelProblem ? cause : new ModelProblem(meaning, { cause });

const UNDRAWN = 'This browser could not draw it.';

interface OpenedFile extends LoadedScene {
  animations: number;
}

async function opened(file: Uint8Array): Promise<OpenedFile> {
  try {
    const { glb, animations } = checkedModel(file);
    return { ...(await loadScene(glb)), animations };
  } catch (error) {
    throw problemOf(error, DAMAGED);
  }
}

/** Throws a `ModelProblem` that says why a file is not shown. */
export async function showModel({ file, signal, onBroken, host, view }: ShowOptions): Promise<ShownModel> {
  const loaded = await opened(file);
  if (signal.aborted) releaseModel(loaded.scene);
  signal.throwIfAborted();
  const held = new Held();
  held.add(() => releaseModel(loaded.scene));
  try {
    const contents = contentsText(contentsOf(loaded.scene, loaded.box, loaded.animations));
    const stage = openStage({ host, view, loaded, held, onBroken: (error) => onBroken(problemOf(error, UNDRAWN)) });
    return { ...stage, contents, close: () => held.release() };
  } catch (error) {
    held.release();
    throw problemOf(error, UNDRAWN);
  }
}
