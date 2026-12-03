// Opaque authoring-tool data: the engine must preserve these bytes without parsing them.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const EDITOR_FILES = {
  'editor/palette.json': Buffer.from('{"items":[{"image":"./signs/x/1.png"}]}\n'),
  'editor/signs/x/1.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};

export async function writeEditorFiles(root) {
  for (const [file, bytes] of Object.entries(EDITOR_FILES)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes);
  }
  await mkdir(path.join(root, 'outside'), { recursive: true });
  await writeFile(path.join(root, 'outside/palette.json'), '{}');
  await writeFile(path.join(root, 'editor/notes.txt'), 'unsupported type');
}
