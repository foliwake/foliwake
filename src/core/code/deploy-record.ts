// The site's last `code.deploy` answer, kept in its state folder (`code-deploy/last.json`) so the
// admin and `site status` can say why new code waits in preview (an automatic release held by a
// check) after the deploy's caller is gone. Written whole and renamed into place; read leniently.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type CodeDeploy, codeDeploySchema } from './schemas.js';

const fileOf = (stateDir: string) => path.join(stateDir, 'code-deploy', 'last.json');

export async function writeDeployRecord(stateDir: string, answer: CodeDeploy): Promise<void> {
  const file = fileOf(stateDir);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(answer, null, 2)}\n`, { mode: 0o644 });
  await rename(temp, file);
}

/** The last deploy, or null when there is none or it cannot be read. */
export async function readDeployRecord(stateDir: string): Promise<CodeDeploy | null> {
  try {
    const parsed = codeDeploySchema.safeParse(JSON.parse(await readFile(fileOf(stateDir), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
