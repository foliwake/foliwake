// Which role may do what: the one table, the same on every server and for every
// client. A procedure names its action; `requireSiteAccess` looks it up here.
export const ROLES = ['admin', 'developer', 'author'] as const;

export type Role = (typeof ROLES)[number];

/**
 * Roles of keys that belong to no person (src/http/ci-keys.ts), never of a member: `ci` reads, prepares and
 * releases code and updates branch previews of its sites, and nothing else (no content, no rollback).
 */
export const KEY_ROLES = ['ci'] as const;

export type GrantRole = Role | (typeof KEY_ROLES)[number];

export const GRANT_ROLES = [...ROLES, ...KEY_ROLES] as const;

/** Who may: every role; `live`: a developer only with the membership's live flag. */
type Rule = { roles: readonly GrantRole[]; developerNeedsLive?: true };

export const ACTIONS = {
  read: { roles: GRANT_ROLES },
  preview: { roles: ROLES },
  'publish.live': { roles: ROLES, developerNeedsLive: true },
  'branches.write': { roles: ['admin', 'developer', 'ci'] },
  'code.prepare': { roles: ['admin', 'developer', 'ci'] },
  'code.release': { roles: ['admin', 'developer', 'ci'], developerNeedsLive: true },
  /** A whole earlier site release, code and pages, made live again: not a page rollback. */
  'release.rollback': { roles: ['admin', 'developer'], developerNeedsLive: true },
  'site.admin': { roles: ['admin'] },
  /** Recreates the site's storage and state; also needs installation authority, the owner. */
  'site.reset-storage': { roles: ['admin'] },
  /** Moves the site's storage elsewhere, and checks where it could go; also needs installation authority. */
  'site.move-storage': { roles: ['admin'] },
  /** The storage graph of a site's pages: keys, sizes and what keeps them. Read only. */
  'storage.inspect': { roles: ['admin'] },
  /** Members and invitations of an organisation. */
  'org.admin': { roles: ['admin'] },
  'org.members.read': { roles: ['admin', 'developer'] },
  /**
   * Data files of a site over `/api/sites/<site>/files/*` (file-layer §6): reading stored files and their facts
   * (with downloads, not offered yet), and the batch check and uploads. People only: a CI key would need an
   * explicit grant (not in v1).
   */
  'files.read': { roles: ROLES },
  'files.write': { roles: ROLES },
  /** The media catalog of a site (docs/contracts/media-catalog.md §9): people only, as for its files. */
  'media.read': { roles: ROLES },
  'media.write': { roles: ROLES },
} as const satisfies Record<string, Rule>;

export type Action = keyof typeof ACTIONS;

export function roleAllows(role: GrantRole, live: boolean, action: Action): boolean {
  const rule: Rule = ACTIONS[action];
  if (!rule.roles.includes(role)) return false;
  return !(role === 'developer' && rule.developerNeedsLive && !live);
}

/** The action a long operation needs, checked again when the executor starts it. */
export const ACTION_OF_OPERATION = {
  sync: 'preview',
  unpublish: 'publish.live',
  /** Versions of a collection's lookup, answered no more. */
  withdraw: 'publish.live',
  /** Changes the preview only. */
  unpreview: 'preview',
  rollback: 'release.rollback',
  create: 'site.admin',
  preview: 'preview',
  publish: 'publish.live',
  'code.prepare': 'code.prepare',
  'code.release': 'code.release',
  /** Earlier code made live again: a release of code, not a rollback of the whole site. */
  'code.rollback': 'code.release',
  /** Prepares and rebuilds; an automatic release is authorized by the deploy itself (code.release). */
  'code.deploy': 'code.prepare',
  'branches.update': 'branches.write',
  'branches.remove': 'branches.write',
  'branches.bootstrap': 'branches.write',
  'site.reset-storage': 'site.reset-storage',
  'site.move-storage': 'site.move-storage',
  /** Undoes a move, or deletes the old copy a move kept: the move's own action. */
  'site.cancel-storage-move': 'site.move-storage',
  'site.remove-old-storage': 'site.move-storage',
} as const satisfies Record<string, Action>;

/**
 * Every action a long operation needs, from its kind and input, checked again when the executor starts
 * it. A preview that brings code (a pushed commit) is also a code preparation.
 */
export function actionsOfOperation(kind: keyof typeof ACTION_OF_OPERATION, input: unknown): Action[] {
  const brings = kind === 'preview' && input !== null && typeof input === 'object' && (input as { code?: unknown }).code != null;
  return brings ? [ACTION_OF_OPERATION[kind], 'code.prepare'] : [ACTION_OF_OPERATION[kind]];
}
