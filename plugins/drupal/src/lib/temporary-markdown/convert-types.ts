// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// The shapes the converter exchanges with its caller: problems, embedded media and link requests and
// their resolved targets, and the converted blocks.

export type Problem = { code: string; message: string; line: number; column: number; element: string };
export type EmbedKey = { kind: 'media' | 'file'; uuid: string };
export type EmbedTarget = { ok: true; name: string; alt: string } | { ok: false; code: string; message: string };
export type LinkTarget = { ok: true; url: string } | { ok: false; code: string; message: string };
export type LinkRequest = { href: string; entityType: string | null; entityUuid: string | null };
export type ConvertContext = { embed: (key: EmbedKey) => EmbedTarget; link: (request: LinkRequest) => LinkTarget };
export type Block = { markdown: string; line: number; column: number; element: string };
export type Converted =
  | { ok: true; blocks: Block[]; summary: string | null; warnings: Problem[] }
  | { ok: false; problems: Problem[]; warnings: Problem[] };
