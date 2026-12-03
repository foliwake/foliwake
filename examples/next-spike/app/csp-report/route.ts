const reports: unknown[] = [];
export async function POST(req: Request) { reports.push(await req.text()); console.log('CSP-REPORT', reports.length); return new Response(null, { status: 204 }); }
