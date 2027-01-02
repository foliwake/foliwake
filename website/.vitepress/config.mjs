import { defineConfig } from 'vitepress';

const HOST = 'https://docs.foliwake.org';

/** The one address of a page for search engines: the server answers `/guide/faq` and `/guide/faq.html` alike. */
function canonicalLink({ pageData }) {
  if (pageData.relativePath === '404.md') return [];
  const page = pageData.relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '');
  return [['link', { rel: 'canonical', href: `${HOST}/${page}` }]];
}

export default defineConfig({
  title: 'Foliwake',
  description: 'Foliwake takes content from where you write it, shows a preview and publishes a fast website that keeps running without your CMS.',
  // Served at the root of its own host; set DOCS_BASE (for example /docs/) to build for a sub-path.
  base: process.env.DOCS_BASE || '/',
  cleanUrls: true,
  sitemap: { hostname: HOST },
  transformHead: canonicalLink,
  srcExclude: ['README.md'],
  // Favicons from public/ (sources: design/brand-src/). Head links are not rebased, so the base is prefixed here.
  head: [
    ['link', { rel: 'icon', href: `${process.env.DOCS_BASE || '/'}favicon.ico`, sizes: '32x32' }],
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${process.env.DOCS_BASE || '/'}favicon.svg` }],
    ['link', { rel: 'apple-touch-icon', href: `${process.env.DOCS_BASE || '/'}apple-touch-icon.png` }],
  ],
  // VitePress checks internal links during production builds by default.
  themeConfig: {
    logo: { src: '/brand/foliwake-logo.png', alt: 'Foliwake' },
    siteTitle: false,
    nav: [
      { text: 'Guide', link: '/guide/quickstart' },
      { text: 'FAQ', link: '/guide/faq' },
      { text: 'SDK docs', link: 'https://sdk.foliwake.org' },
    ],
    sidebar: [
      {
        text: 'Start',
        items: [
          { text: 'Introduction', link: '/' },
          { text: 'Why Foliwake?', link: '/guide/why-foliwake' },
          { text: 'FAQ: why use it?', link: '/guide/faq' },
          { text: 'Quickstart', link: '/guide/quickstart' },
        ],
      },
      {
        text: 'SDK docs (sdk.foliwake.org)',
        items: [
          { text: 'Write blocks', link: 'https://sdk.foliwake.org/blocks/start' },
          { text: 'Check a site\'s code', link: 'https://sdk.foliwake.org/blocks/site-check' },
          { text: 'Embed pages in apps', link: 'https://sdk.foliwake.org/embed/next' },
          { text: 'Package reference', link: 'https://sdk.foliwake.org/reference/' },
        ],
      },
      {
        text: 'Concepts',
        items: [
          { text: 'Architecture and concepts', link: '/guide/concepts' },
          { text: 'How Foliwake works (for developers)', link: '/guide/how-foliwake-works' },
        ],
      },
      {
        text: 'Write and publish',
        items: [
          { text: 'Writing content', link: '/guide/writing-content' },
          { text: 'Media', link: '/guide/media' },
          { text: 'Preview and publish', link: '/guide/preview-publish' },
          { text: 'Data files', link: '/guide/data-files' },
          { text: 'References in text', link: '/guide/references-in-text' },
          { text: 'Redirects', link: '/guide/redirects' },
          { text: 'Sitemap', link: '/guide/sitemap' },
          { text: 'A site in several languages', link: '/guide/languages' },
          { text: 'Blocks for members only', link: '/guide/closed-blocks' },
          { text: 'Structured content', link: '/guide/structured-content' },
          { text: 'Author extension', link: '/guide/author-extension' },
          { text: 'Work with an AI agent', link: '/guide/ai-agents' },
          { text: 'Older page forms', link: '/guide/older-page-forms' },
        ],
      },
      {
        text: 'Content sources',
        items: [
          { text: 'Sources overview', link: '/guide/sources' },
          { text: 'Google Drive folder', link: '/guide/connect-google-drive' },
          { text: 'Git repository', link: '/guide/connect-git' },
          { text: 'Publish from Drupal', link: '/guide/drupal-publishing' },
          { text: 'Connect the Drupal editor', link: '/guide/drupal-integration' },
        ],
      },
      {
        text: 'Build the frontend',
        items: [
          { text: 'Create a site frontend', link: '/guide/create-a-site' },
          { text: 'Develop a frontend', link: '/guide/frontend-development' },
          { text: 'Tutorial: blocks', link: '/guide/tutorial-blocks' },
          { text: 'Write a block', link: '/guide/write-a-block' },
          { text: 'Frontend components', link: '/guide/frontend-components' },
          { text: 'Page templates', link: '/guide/templates' },
          { text: 'Header and footer', link: '/guide/header-and-footer' },
          { text: 'Icons and link previews', link: '/guide/head-and-social-previews' },
          { text: 'Block examples and Storybook', link: '/guide/block-examples' },
          { text: 'Roll out frontend code', link: '/guide/code-rollout' },
          { text: 'Branch previews', link: '/guide/branch-previews' },
          { text: 'Embed pages in React or Next', link: '/guide/embed-in-react' },
        ],
      },
      {
        text: 'Run Foliwake',
        items: [
          { text: 'Install with Docker', link: '/guide/docker-installation' },
          { text: 'Versions and updates', link: '/guide/versions-and-updates' },
          { text: 'Backup and restore', link: '/guide/backup-and-restore' },
          { text: 'Run Foliwake for a team', link: '/guide/run-for-a-team' },
          { text: 'Operate a site', link: '/guide/operate' },
          { text: 'Configuration and storage', link: '/guide/configuration-storage' },
          { text: 'Accounts, roles and sign-in', link: '/guide/accounts' },
          { text: 'Deploy the Cloudflare Worker delivery service', link: '/guide/deploy-cloudflare-worker' },
        ],
      },
      {
        text: 'Migrate',
        items: [
          { text: 'Migrate step by step', link: '/guide/migrate-step-by-step' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'CLI reference', link: '/reference/cli' },
          { text: 'Site settings', link: '/reference/site-settings' },
          { text: 'Feature status', link: '/reference/status' },
          { text: 'Troubleshooting', link: '/reference/troubleshooting' },
          { text: 'Current limitations', link: '/reference/limitations' },
        ],
      },
    ],
    search: { provider: 'local' },
  },
});
