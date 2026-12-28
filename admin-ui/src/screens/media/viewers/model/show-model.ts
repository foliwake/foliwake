// A model file made visible. This module brings the 3D library with it: it is loaded when somebody asks to look at a
// model, never with the dashboard (../model.tsx).
import { checkedModel } from './check';
import { contentsOf } from './contents';
import { type LoadedScene, loadScene } from './load-scene';
import { DAMAGED, ModelProblem } from './problem';
import { releaseModel } from './release';
import { type Stage, type StageOptions, openStage } from './stage';
import { contentsText } from './words';

export interface ShownModel extends Stage {
  /** What is in it, in words. */
  contents: string;
}

export interface ShowOptions extends Omit<StageOptions, 'loaded'> {
  file: Uint8Array;
  signal: AbortSignal;
}

interface OpenedFile extends LoadedScene {
  animations: number;
}

/** Anything the check or the library stumbles over in a file is damage of it; their own words are for the console. */
async function opened(file: Uint8Array): Promise<OpenedFile> {
  try {
    const { glb, animations } = checkedModel(file);
    return { ...(await loadScene(glb)), animations };
  } catch (cause) {
    throw cause instanceof ModelProblem ? cause : new ModelProblem(DAMAGED, { cause });
  }
}

/** Throws a `ModelProblem` that says why a file is not shown. */
export async function showModel({ file, signal, ...options }: ShowOptions): Promise<ShownModel> {
  const loaded = await opened(file);
  try {
    signal.throwIfAborted();
    const contents = contentsText(contentsOf(loaded.scene, loaded.box, loaded.animations));
    return { contents, ...openStage({ ...options, loaded }) };
  } catch (error) {
    releaseModel(loaded.scene);
    throw error;
  }
}
