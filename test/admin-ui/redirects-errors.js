// Record errors on every page, including the first navigation. An injected failure excuses
// one browser resource error at precisely the intercepted URL, on that page only.
const expected = new WeakMap();

export function expectFailure(page, request, status) {
  expected.get(page).push({ url: request.url(), status: String(status) });
}

export async function navigate(page, problems, go) {
  const allowed = [];
  expected.set(page, allowed);
  page.on('pageerror', (error) => problems.push(String(error.stack ?? error)));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const { url } = message.location();
    const text = message.text();
    const pattern = /^Failed to load resource: (?:the server responded with a status of (\d{3})\b|(net::ERR_ABORTED)$)/;
    const match = pattern.exec(text);
    const status = match?.[1] ?? match?.[2];
    const index = allowed.findIndex((item) => item.url === url && item.status === status);
    if (index >= 0) allowed.splice(index, 1);
    else problems.push(`${url} ${text}`);
  });
  await go();
}
