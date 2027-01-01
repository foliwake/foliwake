// The admin's icon vocabulary (design 2026-11-16 §2, §4.1): one lucide icon per concept, so a stage,
// a verb or a state looks the same on every screen. Named imports only (tree-shaking): never
// `import * as`, never an icon looked up by a string name. Screens take `Image`, `Link` … through
// `ICON.*` rather than as bare names (they shadow globals and types).
import {
  ArrowLeftRight,
  Check,
  Building2,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Cloud,
  CloudDownload,
  CloudUpload,
  Database,
  ExternalLink,
  Eye,
  FilePen,
  FilePlus,
  FileText,
  FileX,
  Folder,
  FolderGit2,
  FolderInput,
  GitBranch,
  Globe,
  HardDrive,
  Image,
  KeyRound,
  Link,
  LoaderCircle,
  Lock,
  MoveRight,
  Package,
  PanelTop,
  Plug,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Scaling,
  SearchX,
  Server,
  Settings2,
  Signpost,
  Tag,
  Terminal,
  TriangleAlert,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';

/** Objects and verbs: one icon per concept across the admin (design 2026-11-16 §2.1, §2.2). */
export const ICON = {
  source: FolderInput,
  sourceDrive: HardDrive,
  sourceGit: FolderGit2,
  sourceFolder: Folder,
  sourceCms: Server,
  sourceCli: Terminal,
  preview: Eye,
  live: Globe,
  pages: FileText,
  code: GitBranch,
  storage: Database,
  /** Where releases live: this server's disk, or a bucket in a cloud service. */
  storageDisk: HardDrive,
  storageCloud: Cloud,
  /** Moving a site's storage elsewhere. */
  move: ArrowLeftRight,
  cache: Zap,
  addresses: Link,
  media: Image,
  /** An old address that leads to a page. */
  redirects: Signpost,
  credentials: KeyRound,
  access: Lock,
  /** Installation-wide: sites, shared services, hosting domains. */
  installation: Building2,
  danger: TriangleAlert,
  take: CloudDownload,
  publish: CloudUpload,
  release: Rocket,
  rollback: RotateCcw,
  deploy: Package,
  other: Settings2,
  /** «Read again» only (Reload, Re-read settings): never a fetch or a check. */
  reload: RefreshCw,
  /** A read-only probe (Check connection, Check access). */
  check: Plug,
  /** Image processing (validate & generate variants). */
  processing: Scaling,
  external: ExternalLink,
  add: Plus,
  name: Tag,
  /** A filter that matches nothing. */
  noMatch: SearchX,
  /** A shared part of every page: the site's header or footer. */
  shared: PanelTop,
} as const satisfies Record<string, LucideIcon>;

/** States (§2.3): the overlay of a StatusIcon, an EmptyState's icon, the colour of a stand-alone icon. */
export type Tone = 'ok' | 'quiet' | 'empty' | 'running' | 'changed' | 'waiting' | 'warning' | 'error' | 'failed';

export const TONE_ICON: Record<Tone, LucideIcon> = {
  ok: CircleCheck,
  quiet: CircleCheck,
  empty: CircleDashed,
  running: LoaderCircle,
  changed: FilePen,
  waiting: Clock,
  warning: TriangleAlert,
  error: CircleAlert,
  failed: CircleX,
};

export const TONE_TEXT: Record<Tone, string> = {
  ok: 'text-success',
  quiet: 'text-muted-foreground',
  empty: 'text-muted-foreground',
  running: 'text-primary',
  changed: 'text-mark',
  waiting: 'text-warning',
  warning: 'text-warning',
  error: 'text-destructive',
  failed: 'text-destructive',
};

export const TONE_CIRCLE: Record<Tone, string> = {
  ok: 'bg-info-surface text-success',
  quiet: 'bg-muted text-muted-foreground',
  empty: 'bg-muted text-muted-foreground',
  running: 'bg-accent text-accent-foreground',
  changed: 'bg-mark-surface text-mark',
  waiting: 'bg-warning-surface text-warning',
  warning: 'bg-warning-surface text-warning',
  error: 'bg-danger-surface text-destructive',
  failed: 'bg-danger-surface text-destructive',
};

/** A page's state against live (ReleasePage['state']), shown in its status badge. */
export const PAGE_STATE_ICON = { changed: FilePen, new: FilePlus, moved: MoveRight, same: Check, 'live-only': Globe } as const satisfies Record<string, LucideIcon>;

/** A waiting edit of a page in its source (the row's pending badge): removed, else changed. */
export const pendingIcon = (kind: string): LucideIcon => (kind === 'removed' ? FileX : FilePen);

/** A step chip's state (done, failed, waiting; a running step shows the Spinner instead). */
export const STEP_ICON: Record<string, LucideIcon> = { done: Check, succeeded: Check, failed: X, waiting: CircleDashed };

/** The kind of an operation (OperationKind), shown in its row. */
export const KIND_ICON = {
  sync: CloudDownload,
  preview: Eye,
  publish: CloudUpload,
  release: Rocket,
  rollback: RotateCcw,
  deploy: Package,
  branch: GitBranch,
  other: Settings2,
} as const satisfies Record<string, LucideIcon>;

const DRIVE: ReadonlySet<string> = new Set(['google-drive-markdown', 'google-docs']);
const GIT: ReadonlySet<string> = new Set(['git-markdown', 'github', 'gitlab']);

/** A content source's icon by its plugin (Drive, Git, a local folder, a CMS, CLI push), else the generic source. */
export function iconForSource(source: { plugin: string; mode?: string | undefined }): LucideIcon {
  if (DRIVE.has(source.plugin)) return ICON.sourceDrive;
  if (GIT.has(source.plugin)) return ICON.sourceGit;
  if (source.mode === 'working-folder' || source.plugin === 'local-markdown') return ICON.sourceFolder;
  if (source.plugin === 'drupal') return ICON.sourceCms;
  if (source.plugin === 'cli-push') return ICON.sourceCli;
  return ICON.source;
}

/** The icon of several sources together (the path strip's card 1): Drive when every enabled one is on Drive, the only one's, else the generic source. */
export function iconForSources(sources: readonly { plugin: string; mode?: string | undefined; enabled: boolean }[]): LucideIcon {
  const used = sources.filter((s) => s.enabled);
  if (used.length > 0 && used.every((s) => DRIVE.has(s.plugin))) return ICON.sourceDrive;
  const [only] = used;
  return used.length === 1 && only ? iconForSource(only) : ICON.source;
}
