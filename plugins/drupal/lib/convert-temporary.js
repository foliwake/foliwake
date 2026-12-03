// TEMPORARY until the document model API exists — NOT a shared or universal
// HTML → Markdown converter.
//
// Foliwake Markdown stays an authoring format; a small, versioned internal
// document model (mdast-compatible nodes + typed components) is being
// planned. Until that API exists, this connector still has to return
// Foliwake Markdown (the current contract), so the Drupal `basic_html` →
// Markdown conversion lives behind THIS boundary only. It is meant to be
// replaced later by "Drupal HTML → HTML AST → document model" without
// touching fetching, identity, media or dependency code (lib/session.js
// imports nothing else from lib/temporary-markdown/).
//
// Agreed behaviour (DR-5, DR-9): allowlist; unsupported or malformed input
// → a clear page error naming the element, position and reason; no silent
// loss; no arbitrary HTML or attributes pass through.
export { parseFragment } from './temporary-markdown/html.js';
export { collectEmbeds, destination, escapeInline, escapeLineStart, isUuid, summaryOf, toMarkdown } from './temporary-markdown/convert.js';

/**
 * @typedef {import('./temporary-markdown/convert.js').Problem} Problem
 * @typedef {import('./temporary-markdown/convert.js').LinkTarget} LinkTarget
 * @typedef {import('./temporary-markdown/convert.js').EmbedTarget} EmbedTarget
 */
