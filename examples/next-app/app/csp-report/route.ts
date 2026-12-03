// Where browsers report CSP violations (report-uri). The example only logs them.
export async function POST(request: Request) {
  const text = (await request.text()).slice(0, 2000);
  console.warn(`[csp-report] ${text}`);
  return new Response(null, { status: 204 });
}
