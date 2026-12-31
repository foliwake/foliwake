// Which build of the engine this is. The image carries it as version.json (deploy/docker/write-version.mjs), made
// from what the official workflow found in Git (tools/engine-identity.mjs). `position` is the number of commits on
// main up to this one, first parents only: it orders the official builds. The file is a statement, not a proof:
// anybody can build an image with the same values, and an image made from an official one inherits them.
import { z } from 'zod';

const NUMBER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export const positionForm = z.number().int().positive();
export const commitForm = z.string().regex(/^[0-9a-f]{40}$/);
const release = z.strictObject({ number: z.string().max(100).regex(NUMBER), position: positionForm });

/** Built from main; `release`: the newest published release in it. */
const mainBuild = z
  .strictObject({ kind: z.literal('main'), commit: commitForm, position: positionForm, release: release.nullable() })
  .refine((build) => build.release === null || build.release.position <= build.position);

/** A release: `release` names itself. */
const releaseBuild = z
  .strictObject({ kind: z.literal('release'), commit: commitForm, position: positionForm, release })
  .refine((build) => build.release.position === build.position);

/** Any other build. It claims no commit and no position: nobody checked them. */
const developmentBuild = z.strictObject({
  kind: z.literal('development'),
  commit: z.null(),
  position: z.null(),
  release: z.null(),
});

const engineBuild = z.union([mainBuild, releaseBuild, developmentBuild]);

export type EngineBuild = z.infer<typeof engineBuild>;

export const DEVELOPMENT: EngineBuild = { kind: 'development', commit: null, position: null, release: null };

/** The build that `text` (version.json) describes; null when the text is damaged. */
export function parseEngineBuild(text: string): EngineBuild | null {
  try {
    return engineBuild.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

function mainText({ commit, position, release }: z.infer<typeof mainBuild>): string {
  const shortCommit = commit.slice(0, 7);
  if (release === null) return `unreleased (${shortCommit})`;
  const later = position - release.position;
  if (later === 0) return release.number;
  return `${release.number} + ${later} ${later === 1 ? 'commit' : 'commits'} (${shortCommit})`;
}

/** The version as people read it, everywhere. `buildId`: the hash of the build's sources; null when unknown. */
export function versionText(build: EngineBuild | null, buildId: string | null): string {
  if (build?.kind === 'release') return build.release.number;
  if (build?.kind === 'main') return mainText(build);
  if (build === null) return `unknown version (build ${buildId ?? 'unknown'})`;
  return buildId === null ? 'development build' : `development build ${buildId}`;
}
