// The plugin catalog (registry.ts): connectors shipped with the engine and planned providers. Data only.
import type { PlannedPlugin, PluginGroup } from './registry-types.js';

/**
 * Connectors shipped with the engine (plugins/*, the engine's own workspace
 * dependencies): plugin ID → package. A registry entry {"shipped": id}
 * selects one; the engine's default foliwake.plugins.json selects them all.
 */
export const SHIPPED_CONNECTORS: Readonly<Record<string, string>> = Object.freeze({
  drupal: '@foliwake/drupal',
  'git-markdown': '@foliwake/git-markdown',
  'google-docs': '@foliwake/google-docs',
  'google-drive-markdown': '@foliwake/google-drive-markdown',
});

/**
 * Shipped connectors the engine's default foliwake.plugins.json does NOT select
 * (opt-in): their package is installed with the engine (a checkout, the Docker
 * image), so an explicit registry file can enable one with {"shipped": id}; by
 * default they are "Disabled by configuration". None since 2026-11-17 (owner
 * decision): google-drive-markdown was opt-in until it ran on real Drive.
 */
export const OPT_IN_CONNECTORS: readonly string[] = Object.freeze([]);

/** Catalog facts of a shipped connector, known without importing it (a disabled one is never imported). */
export const SHIPPED_CATALOG: Readonly<Record<string, { displayName: string; group: PluginGroup; summary: string }>> =
  Object.freeze({
    drupal: {
      displayName: 'Drupal (articles)',
      group: 'publishing',
      summary: 'Content types, fields and media from Drupal.',
    },
    'git-markdown': {
      displayName: 'Git repository (Markdown)',
      group: 'git-and-custom',
      summary: 'Markdown and images in a content repository.',
    },
    'google-docs': {
      displayName: 'Google Docs',
      group: 'documents',
      summary: 'Documents and images from Google Drive.',
    },
    'google-drive-markdown': {
      displayName: 'Google Drive folder (Markdown)',
      group: 'documents',
      summary: 'Markdown files and images in a Google Drive folder.',
    },
  });

// Labels and summaries follow the dashboard mock (docs/mocks/configuration-dashboard/app.js).
function planned(id: string, displayName: string, group: PluginGroup, summary: string, reason: string): PlannedPlugin {
  return Object.freeze({ id, displayName, group, status: 'planned', summary, reason });
}

// The shipped connectors (SHIPPED_CONNECTORS) are not planned: they are installed, disabled or unavailable.
export const PLANNED_PLUGINS: readonly PlannedPlugin[] = Object.freeze([
  planned(
    'microsoft-word',
    'Microsoft Word',
    'documents',
    'Documents in SharePoint or OneDrive.',
    'Not available yet. It needs a Microsoft Graph authorization (credential reference), a site or drive and folder, and conversion of supported Word structure, images and revisions.',
  ),
  planned(
    'notion',
    'Notion',
    'documents',
    'Pages and knowledge bases from your workspace.',
    'Not available yet. It needs a Notion integration token reference, selected pages or a data source, and a mapping of supported blocks; unsupported blocks must produce diagnostics.',
  ),
  planned(
    'wordpress',
    'WordPress',
    'publishing',
    'Pages, posts and media from WordPress.',
    'Not available yet. It needs the WordPress REST API address, a credential reference, selected content types and a mapping of supported editor blocks.',
  ),
  planned(
    'ghost',
    'Ghost',
    'publishing',
    'Articles, pages, authors and tags.',
    'Not available yet. It needs the Ghost API address, a Content API key reference and a content selection; draft preview needs a separately authenticated approach.',
  ),
  planned(
    'aem',
    'Headless AEM',
    'structured',
    'Content from an AEM-compatible API.',
    'Not available yet. It needs a separately agreed AEM-compatible read API with a test endpoint, a credential reference and a content root/model mapping; no proprietary AEM jars.',
  ),
  planned(
    'strapi',
    'Strapi',
    'structured',
    'Content types, components and media.',
    'Not available yet. It needs the Strapi API address, a token reference and a content-type, component and media mapping.',
  ),
  planned(
    'directus',
    'Directus',
    'structured',
    'Collections, fields and related assets.',
    'Not available yet. It needs the Directus API address, a token reference and a collection, field, relationship and asset mapping.',
  ),
  planned(
    'contentful',
    'Contentful',
    'structured',
    'Entries and assets from a content space.',
    'Not available yet. It needs the space and environment, delivery/preview credential references and a content-type, rich-text and asset mapping.',
  ),
  planned(
    'sanity',
    'Sanity',
    'structured',
    'Documents and assets from a dataset.',
    'Not available yet. It needs the project and dataset, a credential reference and a document mapping that defines which published or draft versions are eligible.',
  ),
  planned(
    'custom-api',
    'Custom API',
    'git-and-custom',
    'Lessons or pages from your own application.',
    'Not available yet. It needs an API endpoint (for example a Rails JSON API), a credential reference and an explicit response schema mapping IDs, text, images and revisions to pages; a URL alone is not an integration.',
  ),
]);
