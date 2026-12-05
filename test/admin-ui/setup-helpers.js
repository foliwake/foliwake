import '../isolate-ledger.js';
// Drives the one-step "Add site" sheet (admin-ui/src/screens/setup): Name, Pages, Code and Storage on one
// page, then "Create site and prepare preview" (finalize, then storage and the first preview).
// Shared by the browser tests that used to drive the Add site dialog.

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
  await setup.getByRole('heading', { level: 1, name: 'New site' }).waitFor();
  const create = () => setup.getByRole('button', { name: 'Create site and prepare preview' }).click();
  await setup.getByLabel('Site name').fill(o.name);
  if (o.id) await setup.getByLabel('Site ID').fill(o.id);
  if (o.liveHosts) await setup.getByLabel(/^Live hosts/).fill(o.liveHosts);
  if (o.previewHost) await setup.getByLabel(/^Preview host/).fill(o.previewHost);
  await setup.getByLabel('Content folder').fill(o.content);
  if (o.repository) {
    await setup.locator('input[name="frontend-mode"][value="repository"]').check();
    await setup.getByLabel(/^Repository/).fill(o.repository);
  } else await setup.getByLabel('Local folder only').check();
  await setup.getByLabel('Code folder on the server').fill(o.code);
  await setup.getByLabel('Storage service endpoint').fill(o.endpoint);
  if (o.stateDir) {
    await setup.locator('summary', { hasText: 'Advanced storage' }).click();
    await setup.getByLabel('State folder').fill(o.stateDir);
  }
  if (o.duplicateBucket) {
    // The server's whole-registry validation refuses a bucket another site uses, at the field.
    await setup.getByLabel('Bucket name').fill(o.duplicateBucket.bucket);
    await create();
    await setup.locator('[data-slot="field-error"]').filter({ hasText: o.duplicateBucket.message }).first().waitFor();
  }
  await setup.getByLabel('Bucket name').fill(o.bucket);
  if (o.finalize !== false) {
    await create();
    await setup.getByTestId('setup-finalized').waitFor();
    // The storage and preview steps that follow end (done or refused) before the caller goes on.
    await setup.locator('[data-testid="setup-progress"]:not([data-state="running"])').waitFor();
    await setup.getByRole('button', { name: 'Preparing preview…' }).waitFor({ state: 'detached', timeout: 60_000 });
  }
  return setup;
}
