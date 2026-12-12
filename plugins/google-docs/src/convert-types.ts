// The shapes of the Google Docs → Foliwake Markdown conversion (convert.ts): its input, its output, the
// problems it reports, and the inline segments a paragraph is rendered from.
import type { Origin } from 'foliwake/plugin-api';

export type ElementOrigin = Extract<Origin, { kind: 'element' }>;

/** A problem found while converting, with where it is in the document. */
export interface Issue {
  code: string;
  message: string;
  fix: string | null;
  origin: Origin;
}

/** The front matter of a page (from the reviewed mapping and the document name). */
export interface FrontMatterInput {
  id: string | null;
  path: string | null;
  title: string;
  description: string | null;
  lang: string | null;
  mappingIndex: number;
}

export interface ConvertInput {
  documentId: string;
  tabId: string | null;
  /** DocumentTab-like: { body, inlineObjects, positionedObjects, lists, headers, footers, footnotes } */
  tab: any;
  frontMatter: FrontMatterInput;
  /** inline object ID → document-relative media name */
  images: ReadonlyMap<string, { name: string }>;
}

export interface ConvertOutput {
  markdown: string;
  ranges: Array<{ fromLine: number; toLine: number; origin: Origin }>;
  warnings: Issue[];
  errors: Issue[];
  /** inline object ID → first origin */
  imageOrigins: Map<string, Origin>;
}

/** A run of text of a paragraph, with its marks and its link (a code span when `code`). */
export interface TextSegment {
  kind: 'text';
  text: string;
  bold: boolean;
  italic: boolean;
  link: string | null;
  code?: boolean;
}

/** An image of a paragraph, already written as Markdown. */
export interface ImageSegment {
  kind: 'image';
  markdown: string;
}

/** What renderSegments renders: text runs and images in paragraph order. */
export type RenderSegment = TextSegment | ImageSegment;

/** A formatting problem of a paragraph that Markdown cannot express. */
export interface RenderProblem {
  message: string;
  fix: string;
}
