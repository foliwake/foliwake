import '../isolate-ledger.js';
// Drives the full-page "Add site" setup (admin-ui/src/screens/setup) through
// Website → Content → Frontend → Hosting → Preview and "Add website"
// (finalize). Shared by the browser tests that used to drive the Add site dialog.

/**
 * @param {import('playwright-core').Page} page
 * @param {{ name: string, id?: string, liveHosts?: string, previewHost?: string, content: string, repository?: string, code: string,
 *   endpoint: string, bucket: string, duplicateBucket?: { bucket: string, message: RegExp }, stateDir?: string, finalize?: boolean }} o
 */
export async function setupSite(page, o) {
  // The site switcher's menu holds Add site.
  await page.getByTestId('site-switcher').click();
  await page.getByRole('button', { name: 'Add site' }).first().click();
  const setup = page.getByTestId('setup-page');
  await setup.getByRole('heading', { level: 1, name: 'Set up a website' }).waitFor();
  const next = async (title) => {
    await setup.getByRole('button', { name: 'Continue' }).click();
    if (title) await setup.getByRole('heading', { level: 2, name: title }).waitFor();
  };
  await setup.getByLabel('Website name').fill(o.name);
  if (o.id) await setup.getByLabel('Site ID').fill(o.id);
  if (o.liveHosts) await setup.getByLabel(/^Live hosts/).fill(o.liveHosts);
  if (o.previewHost) await setup.getByLabel(/^Preview host/).fill(o.previewHost);
  await next('Content');
  await setup.getByLabel('Content folder').fill(o.content);
  await next('Frontend');
  if (o.repository) {
    await setup.getByLabel('Git repository').check();
    await setup.getByLabel(/^Repository/).fill(o.repository);
  } else await setup.getByLabel('Local folder only').check();
  await setup.getByLabel('Code folder on the server').fill(o.code);
  await next('Hosting');
  await setup.getByLabel('Storage service endpoint').fill(o.endpoint);
  if (o.stateDir) {
    await setup.locator('summary', { hasText: 'Advanced' }).click();
    await setup.getByLabel('State folder').fill(o.stateDir);
  }
  if (o.duplicateBucket) {
    // The server's whole-registry validation refuses a bucket another site uses, at the field.
    await setup.getByLabel('Bucket name').fill(o.duplicateBucket.bucket);
    await next();
    await setup.locator('[data-slot="field-error"]').filter({ hasText: o.duplicateBucket.message }).first().waitFor();
  }
  await setup.getByLabel('Bucket name').fill(o.bucket);
  await next('Preview');
  if (o.finalize !== false) {
    await setup.getByRole('button', { name: 'Add website' }).click();
    await setup.getByTestId('setup-finalized').waitFor();
  }
  return setup;
}
