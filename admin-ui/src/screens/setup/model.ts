// Setup form model: what the setup page edits, and how it maps to the draft's
// site entry (the configuration's own shape). Only values the user entered are
// sent; the server decides what is missing or invalid (POST /api/drafts/:id/validate,
// finalize). Credential fields hold environment-variable NAMES only.
import type { DraftStage, DraftView, PluginDescriptor, ProjectView, SiteIdRules } from '../../api/types';
import { defaultValue, pruneEmpty } from '../../forms/schema';
import { parseHosts, parseList } from '../../validation';

export const STAGES: { id: DraftStage; title: string; intro: string }[] = [
  { id: 'website', title: 'Website', intro: 'Name the website and choose its stable ID. Addresses are generated from the ID.' },
  { id: 'content', title: 'Content', intro: 'Connect the content source this website’s pages come from.' },
  { id: 'frontend', title: 'Frontend', intro: 'Point to the website code (templates, styles and scripts) on this server.' },
  { id: 'hosting', title: 'Hosting', intro: 'Published pages, images and code versions are stored in an existing S3-compatible bucket.' },
  { id: 'preview', title: 'Preview', intro: 'Add the website, prepare its storage, then prepare a first preview. Nothing is published.' },
];

export const stageIndex = (stage: DraftStage): number => STAGES.findIndex((s) => s.id === stage);

/** The primary content source of a new site (the configuration’s convention). */
export const SOURCE_ID = 'content';

export interface SetupForm {
  name: string;
  id: string;
  /** The ID was typed by the user (no longer follows the name). */
  idEdited: boolean;
  liveHosts: string;
  previewBaseHost: string;
  /** Managed installations: turn generated branch preview hosts off (`branchHostDomain: null`). */
  branchOff: boolean;
  previewTokenEnv: string;
  plugin: string;
  settings: Record<string, unknown>;
  credentials: Record<string, string>;
  ownsText: string;
  frontendMode: 'repository' | 'local';
  repository: string;
  codeRoot: string;
  defaultBranch: string;
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyEnv: string;
  secretKeyEnv: string;
  /** `cache.purgeTokenEnv`: the NAME of the purge-token variable (asked only when the installation has a cache). */
  purgeTokenEnv: string;
  stateDir: string;
  stateDirEdited: boolean;
}

/** A suggested ID from a name: lowercase letters, digits and single hyphens, cut to the served limit. */
export function suggestId(name: string, rules: SiteIdRules | null): string {
  const max = rules?.managedMaxLength ?? rules?.maxLength ?? 40;
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

export const defaultStateDir = (id: string): string => (id ? `./state/${id}` : '');

/** The storage service other sites of this installation use (`<endpoint>/<bucket>` targets), when they agree on one. */
export function installationEndpoint(project: ProjectView): string {
  const endpoints = new Set(project.sites.flatMap((s) => (s.storageTarget ? [s.storageTarget.replace(/\/[^/]*$/, '')] : [])));
  return endpoints.size === 1 ? ([...endpoints][0] ?? '') : '';
}

export function emptyForm(project: ProjectView, plugin: PluginDescriptor | undefined): SetupForm {
  return {
    name: '',
    id: '',
    idEdited: false,
    liveHosts: '',
    previewBaseHost: '',
    branchOff: false,
    previewTokenEnv: '',
    plugin: plugin?.id ?? '',
    settings: plugin ? (defaultValue(plugin.configSchema) as Record<string, unknown>) : {},
    credentials: {},
    ownsText: '/',
    frontendMode: 'repository',
    repository: '',
    codeRoot: '',
    defaultBranch: 'main',
    endpoint: installationEndpoint(project),
    bucket: '',
    region: '',
    accessKeyEnv: '',
    secretKeyEnv: '',
    purgeTokenEnv: '',
    stateDir: '',
    stateDirEdited: false,
  };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The form of a saved draft (resume). */
export function formFromDraft(draft: DraftView, project: ProjectView, plugins: PluginDescriptor[], rules: SiteIdRules | null): SetupForm {
  const site = draft.site;
  const source = Array.isArray(site.sources) ? site.sources.find((s) => s.id === SOURCE_ID) ?? site.sources[0] : undefined;
  const plugin = plugins.find((p) => p.id === source?.plugin) ?? plugins.find((p) => p.id === 'local-markdown') ?? plugins[0];
  const base = emptyForm(project, plugin);
  const id = str(site.id);
  const code = site.code ?? { root: '' };
  const storage = site.storage ?? { endpoint: '', bucket: '' };
  return {
    ...base,
    name: draft.name,
    id,
    idEdited: id !== '' && id !== suggestId(draft.name, rules),
    liveHosts: (site.liveHosts ?? []).join(', '),
    previewBaseHost: str(site.previewBaseHost),
    branchOff: site.branchHostDomain === null,
    previewTokenEnv: str(site.previewTokenEnv),
    plugin: source?.plugin ?? base.plugin,
    settings: source?.settings ? { ...base.settings, ...source.settings } : base.settings,
    credentials: { ...(source?.credentials ?? {}) },
    ownsText: source ? source.owns.join('\n') : base.ownsText,
    frontendMode: code.repository === null ? 'local' : 'repository',
    repository: str(code.repository),
    codeRoot: str(code.root),
    defaultBranch: str(code.defaultBranch) || 'main',
    endpoint: str(storage.endpoint) || base.endpoint,
    bucket: str(storage.bucket),
    region: str(storage.region),
    accessKeyEnv: str(storage.accessKeyEnv),
    secretKeyEnv: str(storage.secretKeyEnv),
    purgeTokenEnv: str(site.cache?.purgeTokenEnv),
    stateDir: str(site.stateDir),
    stateDirEdited: str(site.stateDir) !== '' && str(site.stateDir) !== defaultStateDir(id),
  };
}

/**
 * The draft's site entry from the form: only what was entered (the draft is
 * allowed to be incomplete). `managed`: the installation generates addresses,
 * so empty host fields are left out.
 */
export function siteFromForm(form: SetupForm, { managed, plugin }: { managed: boolean; plugin: PluginDescriptor | undefined }): Record<string, unknown> {
  const site: Record<string, unknown> = {};
  if (form.id) site.id = form.id;
  const liveHosts = parseHosts(form.liveHosts);
  if (liveHosts.length) site.liveHosts = liveHosts;
  const preview = form.previewBaseHost.trim().toLowerCase();
  if (preview) site.previewBaseHost = preview;
  if (managed && form.branchOff) site.branchHostDomain = null;
  if (form.previewTokenEnv.trim()) site.previewTokenEnv = form.previewTokenEnv.trim();
  if (form.plugin) {
    const credentials = Object.fromEntries(Object.entries(form.credentials).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
    site.sources = [
      {
        id: SOURCE_ID,
        plugin: form.plugin,
        owns: parseList(form.ownsText),
        settings: plugin ? pruneEmpty(plugin.configSchema, form.settings) : form.settings,
        ...(Object.keys(credentials).length ? { credentials } : {}),
      },
    ];
  }
  if (form.codeRoot.trim() || form.repository.trim()) {
    site.code = {
      root: form.codeRoot.trim(),
      repository: form.frontendMode === 'local' ? null : form.repository.trim(),
      ...(form.defaultBranch.trim() ? { defaultBranch: form.defaultBranch.trim() } : {}),
    };
  }
  if (form.endpoint.trim() || form.bucket.trim()) {
    site.storage = {
      endpoint: form.endpoint.trim(),
      bucket: form.bucket.trim(),
      ...(form.region.trim() ? { region: form.region.trim() } : {}),
      ...(form.accessKeyEnv.trim() ? { accessKeyEnv: form.accessKeyEnv.trim() } : {}),
      ...(form.secretKeyEnv.trim() ? { secretKeyEnv: form.secretKeyEnv.trim() } : {}),
    };
  }
  if (form.purgeTokenEnv.trim()) site.cache = { purgeTokenEnv: form.purgeTokenEnv.trim() };
  const stateDir = form.stateDirEdited ? form.stateDir.trim() : defaultStateDir(form.id);
  if (stateDir && (form.stateDirEdited || site.storage)) site.stateDir = stateDir;
  return site;
}

/** The connection fields of a check, as the server digests them (src/admin/drafts.ts connectionOf). */
export function connectionOf(site: Record<string, unknown>, key: string): string {
  const s = site as { id?: unknown; code?: { root?: unknown; repository?: unknown }; storage?: unknown; stateDir?: unknown; sources?: Array<Record<string, unknown>> };
  if (key === 'repository') return JSON.stringify([s.code?.root ?? null, s.code?.repository ?? null]);
  if (key === 'storage-access') return JSON.stringify([s.id ?? null, s.storage ?? null, s.stateDir ?? null]);
  const source = s.sources?.find((x) => x.id === key.slice('source:'.length));
  return JSON.stringify(source ? [source.plugin ?? null, source.settings ?? null, source.credentials ?? null] : null);
}

/** Field paths of each stage (to send a server error to the stage that owns it). */
export function stageOfField(field: string): DraftStage {
  if (/^sources\b/.test(field)) return 'content';
  if (/^code\b/.test(field)) return 'frontend';
  if (/^(storage|stateDir|cache)\b/.test(field)) return 'hosting';
  return 'website';
}

/** Client hint from the SERVED rules (the server stays authoritative). */
export function idHint(id: string, rules: SiteIdRules | null, managed: boolean, branchOff: boolean): string | undefined {
  if (!rules) return undefined;
  if (!id) return 'Enter a site ID.';
  if (id.length < rules.minLength || id.length > rules.maxLength || !new RegExp(rules.pattern).test(id)) return rules.rules.slice(0, 2).join(' ');
  if (managed && !branchOff && rules.managedMaxLength !== undefined && (id.length > rules.managedMaxLength || (rules.managedPattern && !new RegExp(rules.managedPattern).test(id)))) {
    return rules.rules.find((r) => r.includes('branch preview')) ?? `Use at most ${rules.managedMaxLength} characters, or turn branch previews off under Advanced.`;
  }
  return undefined;
}
