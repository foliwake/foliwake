// A bucket of an S3 service over HTTP, in memory: objects with conditions, ranges and lists, and multipart uploads. It
// takes one key, notes every request, and refuses what a test says. `fault(call)` answers for a request: null (as
// usual), `{ status, code }` or `{ status, body }`, 'drop' (the connection breaks, nothing is done), 'lose' (it is
// done, the answer is lost), or `{ after: n }` (the answer breaks off after n bytes). `locksAll`: as S3 with a default
// retention, it takes no write without a checksum header. `ignoresConditions({ kind, headers })`: the condition of this
// write (`put`, `complete`) is ignored, without a word.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

export const KEY_ID = 'fake-backup-key-id';
export const SECRET_KEY = 'obviously-fake-backup-secret';

const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const errorXml = (code) => `<?xml version="1.0"?><Error><Code>${code}</Code></Error>`;
const no = (status, code) => ({ status, body: errorXml(code) });

async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** What a request is, in one word. */
function kindOf(method, key, query) {
  if (method === 'POST') return query.has('uploads') ? 'create' : 'complete';
  if (method === 'PUT') return query.has('uploadId') ? 'part' : 'put';
  if (method === 'DELETE') return query.has('uploadId') ? 'abort' : 'delete';
  if (key === '') return query.has('object-lock') ? 'lock' : 'list';
  return method.toLowerCase();
}

export async function startBucket({ bucket = 'copies' } = {}) {
  const objects = new Map();
  const uploads = new Map();
  const calls = [];
  const state = {
    fault: () => null,
    ignoresRanges: false,
    ignoresConditions: () => false,
    locksAll: false,
    lock: null,
  };
  let made = 0;

  const stored = (body) => ({ body, etag: `"${md5(body)}"` });

  function write(kind, key, body, headers) {
    const present = objects.get(key);
    if (!state.ignoresConditions({ kind, headers })) {
      if (headers['if-none-match'] === '*' && present) return no(412, 'PreconditionFailed');
      if (headers['if-match'] && headers['if-match'] !== present?.etag) return no(412, 'PreconditionFailed');
    }
    objects.set(key, stored(body));
    return { status: 200, headers: { etag: objects.get(key).etag } };
  }

  function read(key, { range }) {
    const present = objects.get(key);
    if (!present) return no(404, 'NoSuchKey');
    const { body, etag } = present;
    const start = range && !state.ignoresRanges ? Number(/bytes=(\d+)-/.exec(range)[1]) : null;
    if (start === null) return { status: 200, headers: { etag }, body };
    const headers = { etag, 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` };
    return { status: 206, headers, body: body.subarray(start) };
  }

  function list(query) {
    const keys = [...objects.keys()].filter((key) => key.startsWith(query.get('prefix') ?? '')).sort();
    const items = keys.map(
      (key) => `<Contents><Key>${key}</Key><Size>${objects.get(key).body.length}</Size></Contents>`,
    );
    const page = `<IsTruncated>false</IsTruncated>${items.join('')}`;
    return { status: 200, body: `<ListBucketResult>${page}</ListBucketResult>` };
  }

  function complete(key, id, body, headers) {
    const upload = uploads.get(id);
    if (!upload) return no(404, 'NoSuchUpload');
    const numbers = [...body.toString().matchAll(/<PartNumber>(\d+)</g)].map((match) => Number(match[1]));
    const written = write('complete', key, Buffer.concat(numbers.map((number) => upload.parts.get(number))), headers);
    if (written.status !== 200) return written;
    uploads.delete(id);
    const etag = objects.get(key).etag.replaceAll('"', '&quot;');
    return { status: 200, body: `<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>` };
  }

  const answers = {
    create(key) {
      const id = `upload-${++made}`;
      uploads.set(id, { key, parts: new Map() });
      return { status: 200, body: `<R><UploadId>${id}</UploadId></R>` };
    },
    part(key, query, body) {
      const upload = uploads.get(query.get('uploadId'));
      if (!upload) return no(404, 'NoSuchUpload');
      upload.parts.set(Number(query.get('partNumber')), body);
      return { status: 200, headers: { etag: `"${md5(body)}"` } };
    },
    complete: (key, query, body, headers) => complete(key, query.get('uploadId'), body, headers),
    abort(key, query) {
      uploads.delete(query.get('uploadId'));
      return { status: 204 };
    },
    put: (key, query, body, headers) => write('put', key, body, headers),
    get: (key, query, body, headers) => read(key, headers),
    head(key) {
      const { status, headers, body } = read(key, {});
      return { status, headers: { ...headers, 'content-length': body.length }, body: '' };
    },
    list: (key, query) => list(query),
    lock: () => state.lock ?? no(404, 'ObjectLockConfigurationNotFoundError'),
    delete: () => no(403, 'AccessDenied'),
  };

  function answer(call, name, query, body, headers) {
    if (name !== bucket) return no(404, 'NoSuchBucket');
    if (!headers.authorization?.includes(`Credential=${KEY_ID}/`)) return no(403, 'InvalidAccessKeyId');
    const declared = headers['x-amz-content-sha256'];
    const isStated = call.kind === 'part' || call.kind === 'put';
    const md5Header = headers['content-md5'];
    if (isStated && !md5Header && state.locksAll) return no(400, 'InvalidRequest');
    if (md5Header && md5Header !== createHash('md5').update(body).digest('base64')) return no(400, 'BadDigest');
    if (isStated && declared !== sha256(body)) return no(400, 'XAmzContentSHA256Mismatch');
    return answers[call.kind](call.key, query, body, headers);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const [, name, ...rest] = url.pathname.split('/').map(decodeURIComponent);
    const key = rest.join('/');
    const body = await bodyOf(req).catch(() => null);
    if (body === null) return;
    const call = { kind: kindOf(req.method, key, url.searchParams), key, body, headers: req.headers };
    call.part = Number(url.searchParams.get('partNumber'));
    if (call.kind === 'list') call.prefix = url.searchParams.get('prefix') ?? '';
    calls.push(call);
    const fault = await state.fault(call);
    if (fault === 'drop') return void req.socket.destroy();
    const {
      status,
      headers = {},
      body: sent = '',
    } = fault?.status
      ? { body: errorXml(fault.code), ...fault }
      : answer(call, name, url.searchParams, body, req.headers);
    if (fault === 'lose') return void req.socket.destroy();
    res.writeHead(status, { 'content-length': Buffer.byteLength(sent), ...headers });
    if (fault?.after === undefined) return void res.end(req.method === 'HEAD' ? undefined : sent);
    res.write(sent.subarray(0, fault.after), () => setTimeout(() => res.destroy(), 20));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    bucket,
    objects,
    uploads,
    calls,
    state,
    count: (kind) => calls.filter((call) => call.kind === kind).length,
    keys: (folder = '') => [...objects.keys()].filter((key) => key.includes(folder)).sort(),
    json: (key) => JSON.parse(objects.get(key).body.toString()),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
