import {
  ApsoAuthError,
  StorageBucket,
  StorageClient,
  StorageError,
  createClient,
} from '../src';
import { example } from './storage-example';

const root = 'https://example.org/api';
const path = '/workspaces/1/services/2/environments/development/tenants/acme/storage';
const BUCKET = '5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f';
const OBJECT = '7d4e2b9a-1c3f-4a5b-8c6d-9e0f1a2b3c4d';
const VERSION = '2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d';
const OLD = '9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f';
const scope = root + path;
const bucketURL = scope + '/buckets/' + BUCKET;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Call = [string, RequestInit & { headers: Record<string, string> }];
type Route = (url: string, init: Call[1]) => Response | Promise<Response> | undefined;

/** Name to object id for the default list responses. */
let known: Record<string, string>;
let overrides: Route[];
const request = jest.fn();
const original = globalThis.fetch;
const token = jest.fn(() => 'session');
const config = {
  baseURL: root + '/',
  accessToken: token,
  storage: { path, buckets: { invoices: BUCKET }, linkAccessToken: () => 'operator' },
};
const apso = createClient(config);
const bucket = apso.storage.from('invoices');

function object(name: string, id = known[name]) {
  return { id, name, versionId: VERSION, size: 3, mimeType: 'application/pdf' };
}
function json(data: unknown, status = 200) {
  return Response.json(data, { status });
}
function bytes(values: number[], length = String(values.length)) {
  return new Response(new Uint8Array(values), { headers: { 'Content-Length': length } });
}
function page(objects: unknown[], hasMore = false, nextCursor: string | null = null) {
  return json({ objects, count: objects.length, hasMore, nextCursor });
}
async function router(url: string, init: Call[1]): Promise<Response> {
  for (const route of overrides) {
    const response = await route(url, init);
    if (response) return response;
  }
  const { pathname, searchParams } = new URL(url);
  const method = init.method ?? 'GET';
  if (method === 'POST' && pathname.endsWith('/objects'))
    return json({ object: object(searchParams.get('name')!, OBJECT) });
  if (method === 'GET' && pathname.endsWith('/objects')) {
    const filter = searchParams.get('filter');
    if (filter === null) return page([object('invoice.pdf')]);
    return page(known[filter] ? [object(filter)] : []);
  }
  if (pathname.endsWith('/versions'))
    return json({
      versions: [{ id: VERSION, objectId: OBJECT, size: 3, mimeType: 'application/pdf' }],
      count: 1,
      hasMore: false,
      nextCursor: null,
    });
  if (pathname.endsWith('/download')) return bytes([0, 255, 128]);
  if (pathname.endsWith('/links'))
    return json({
      url: 'https://example.org/storage/links/opaque',
      expiresIn: JSON.parse(String(init.body)).expiresIn,
    });
  if (pathname.endsWith('/batch')) {
    const { entries } = JSON.parse(String(init.body));
    return json({
      results: entries.map((entry: { objectId: string; version: string }, index: number) => ({
        index,
        operation: 'remove',
        success: true,
        status: 200,
        objectId: entry.objectId,
        ...(entry.version === 'all' ? { version: 'all' } : { versionId: entry.version }),
      })),
    });
  }
  throw new Error('Unexpected request ' + method + ' ' + url);
}
const calls = () => request.mock.calls as Call[];
const urls = () => calls().map(([url]) => url);
const matching = (part: string) => calls().filter(([url]) => url.includes(part));
async function body(init: Call[1]) {
  return Array.from(new Uint8Array(await new Response(init.body).arrayBuffer()));
}

beforeEach(() => {
  known = { 'invoice.pdf': OBJECT };
  overrides = [];
  token.mockReset().mockImplementation(() => 'session');
  globalThis.fetch = request.mockReset().mockImplementation(router);
});
afterAll(() => {
  globalThis.fetch = original;
});

test('[201.1] uploads a file to a bucket with the active user session', async () => {
  const file = new File([new Uint8Array([0, 255, 128])], 'invoice.pdf', {
    type: 'application/pdf',
  });
  const result = await apso.storage.from('invoices').upload('invoice.pdf', file);
  expect(calls()).toHaveLength(1);
  const [url, init] = calls()[0];
  expect(init.method).toBe('POST');
  expect(url).toBe(bucketURL + '/objects?name=invoice.pdf');
  expect(init.headers.Authorization).toBe('ApsoApplication session');
  expect(init.headers['X-File-Size']).toBe('3');
  expect(init.headers['X-File-Content-Type']).toBe('application/pdf');
  expect(init.headers['X-Upload-Attempt-Id']).toMatch(UUID);
  expect(await body(init)).toEqual([0, 255, 128]);
  expect(result.object).toMatchObject({ id: OBJECT, versionId: VERSION });
});

test('[201.2] lists the files in a bucket page by page', async () => {
  overrides.push((url) =>
    url.endsWith('/objects?limit=1') ? page([object('invoice.pdf')], true, 'a+b') : undefined,
  );
  const first = await bucket.list({ limit: 1 });
  const second = await bucket.list({ limit: 1, cursor: 'a+b' });
  expect(urls()[0].endsWith('/objects?limit=1')).toBe(true);
  expect(urls()[1].endsWith('/objects?limit=1&cursor=a%2Bb')).toBe(true);
  expect(first).toEqual({ objects: [object('invoice.pdf')], count: 1, hasMore: true, nextCursor: 'a+b' });
  expect(second).toEqual({ objects: [object('invoice.pdf')], count: 1, hasMore: false, nextCursor: null });
});

test('[201.3] downloads a file and gets the same bytes in Node', async () => {
  expect(typeof window).toBe('undefined');
  const result = await bucket.download('invoice.pdf');
  const [url, init] = calls()[calls().length - 1];
  expect(init.method).toBe('GET');
  expect(url).toBe(bucketURL + '/objects/' + OBJECT + '/versions/' + VERSION + '/download');
  expect(result).toBeInstanceOf(ArrayBuffer);
  expect(Array.from(new Uint8Array(result))).toEqual([0, 255, 128]);
});

test('[201.4] uploads and downloads the same bytes in a browser runtime', async () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  try {
    expect(typeof window).toBe('object');
    const blob = new Blob([new Uint8Array([0, 255, 128])]);
    await bucket.upload('invoice.pdf', blob);
    const result = await bucket.download('invoice.pdf');
    expect(await body(calls()[0][1])).toEqual([0, 255, 128]);
    expect(result).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(result))).toEqual([0, 255, 128]);
  } finally {
    if (had) (globalThis as { window?: unknown }).window = previous;
    else delete (globalThis as { window?: unknown }).window;
  }
  expect(typeof window).toBe('undefined');
});

test('[201.5] rejects an incomplete download', async () => {
  overrides.push((url) => (url.endsWith('/download') ? bytes([1], '2') : undefined));
  const error = await bucket.download('invoice.pdf').catch((e) => e);
  expect(error).toBeInstanceOf(StorageError);
  expect(error).toMatchObject({ status: 0, message: 'Incomplete download' });
});

test('[201.6] downloads a selected version of a file', async () => {
  await bucket.download('invoice.pdf', { version: OLD });
  expect(urls()[urls().length - 1].endsWith('/versions/' + OLD + '/download')).toBe(true);
});

test('[201.7] lists the versions of a file page by page', async () => {
  const result = await bucket.listVersions('invoice.pdf', { limit: 2, cursor: 'x' });
  expect(
    urls()[urls().length - 1].endsWith('/objects/' + OBJECT + '/versions?limit=2&cursor=x'),
  ).toBe(true);
  expect(result).toEqual({
    versions: [{ id: VERSION, objectId: OBJECT, size: 3, mimeType: 'application/pdf' }],
    count: 1,
    hasMore: false,
    nextCursor: null,
  });
});

test('[201.8] creates a signed URL that expires after 3600 seconds', async () => {
  const result = await bucket.createSignedUrl('invoice.pdf', 3600);
  const links = matching('/links');
  expect(links).toHaveLength(1);
  const [url, init] = links[0];
  expect(init.method).toBe('POST');
  expect(url).toBe(bucketURL + '/objects/' + OBJECT + '/links');
  expect(init.body).toBe(JSON.stringify({ version: VERSION, expiresIn: 3600 }));
  expect(init.headers.Authorization).toBe('Bearer operator');
  expect(result).toEqual({ url: 'https://example.org/storage/links/opaque', expiresIn: 3600 });
});

test('[201.9] removes a list of files and gets one result for each file', async () => {
  const results = await bucket.remove(['invoice.pdf']);
  const batches = matching('/batch');
  expect(batches).toHaveLength(1);
  expect(batches[0][0]).toBe(bucketURL + '/batch');
  expect(batches[0][1].method).toBe('POST');
  expect(JSON.parse(String(batches[0][1].body)).entries).toEqual([
    { operation: 'remove', objectId: OBJECT, version: VERSION },
  ]);
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ index: 0, success: true, status: 200 });
});

test('[201.10] returns a per-file error when one file in a remove batch fails', async () => {
  overrides.push((url) =>
    url.endsWith('/batch')
      ? json({
          results: [
            { index: 0, operation: 'remove', success: false, status: 403, error: 'denied' },
          ],
        })
      : undefined,
  );
  const results = await bucket.remove(['../bad', 'missing.pdf', 'invoice.pdf']);
  expect(results).toHaveLength(3);
  expect(results.map((r) => [r.index, r.status])).toEqual([
    [0, 400],
    [1, 404],
    [2, 403],
  ]);
});

test('[201.11] returns an authentication error when the session is expired', async () => {
  token.mockReturnValueOnce('first').mockReturnValueOnce('second');
  overrides.push((url) => (url.endsWith('/batch') ? json({ message: 'expired' }, 401) : undefined));
  const error = await bucket.remove(['invoice.pdf']).catch((e) => e);
  expect(error).toBeInstanceOf(ApsoAuthError);
  expect(error.status).toBe(401);
  expect(calls().map(([, init]) => init.headers.Authorization)).toEqual([
    'ApsoApplication first',
    'ApsoApplication second',
  ]);
  expect(calls()).toHaveLength(2);
});

test('[201.12] returns an access error when the server denies the bucket', async () => {
  overrides.push(() => json({ message: 'Storage operation denied' }, 403));
  const error = await bucket.list().catch((e) => e);
  expect(error).toBeInstanceOf(ApsoAuthError);
  expect(error).toMatchObject({ status: 403, message: 'Storage operation denied' });
});

test('[201.13] rejects an invalid file name', async () => {
  const error = await bucket.upload('../invoice.pdf', new Uint8Array([1])).catch((e) => e);
  expect(error).toBeInstanceOf(StorageError);
  expect(error).toMatchObject({ status: 400, message: 'Invalid file name' });
  expect(request).not.toHaveBeenCalled();
});

test('[201.14] returns a quota error when the upload exceeds the quota', async () => {
  overrides.push(() =>
    json(
      { code: 'STORAGE_CAPACITY_EXCEEDED', recoveryAction: 'retry_when_capacity_available' },
      409,
    ),
  );
  const error = await bucket.upload('invoice.pdf', new Uint8Array([1])).catch((e) => e);
  expect(error).toBeInstanceOf(StorageError);
  expect(error).toMatchObject({
    status: 409,
    code: 'STORAGE_CAPACITY_EXCEEDED',
    recoveryAction: 'retry_when_capacity_available',
  });
  expect(error.attemptId).toBe(calls()[0][1].headers['X-Upload-Attempt-Id']);
});

test('[201.15] returns a size error when the file is too large', async () => {
  const retrying = createClient({ ...config, retry: true }).storage.from('invoices');
  overrides.push(() => json({ message: 'File too large' }, 413));
  const error = await retrying.upload('invoice.pdf', new Uint8Array([1])).catch((e) => e);
  expect(error).toBeInstanceOf(StorageError);
  expect(error.status).toBe(413);
  expect(request).toHaveBeenCalledTimes(1);
});

test('[201.16] does not replay an upload after an interrupted transfer', async () => {
  const retrying = createClient({ ...config, retry: true }).storage.from('invoices');
  request.mockRejectedValueOnce(new TypeError('offline'));
  const error = await retrying.upload('invoice.pdf', new Uint8Array([1])).catch((e) => e);
  expect(error).toBeInstanceOf(StorageError);
  expect(error.status).toBe(0);
  expect(error.attemptId).toMatch(UUID);
  expect(request).toHaveBeenCalledTimes(1);
  await retrying.upload('invoice.pdf', new Uint8Array([1]), { attemptId: error.attemptId });
  expect(calls()[1][1].headers['X-Upload-Attempt-Id']).toBe(error.attemptId);
});

test('[201.17] sends no provider key or administrator token in a storage request', async () => {
  const server = createClient({ ...config, apiKey: 'server-secret', accessToken: 'session' });
  const files = server.storage.from('invoices');
  await files.upload('invoice.pdf', new Uint8Array([1]));
  await files.list();
  await files.download('invoice.pdf');
  await files.remove(['invoice.pdf']);
  expect(calls().length).toBeGreaterThanOrEqual(4);
  for (const [, init] of calls()) {
    expect(Object.keys(init.headers).map((k) => k.toLowerCase())).not.toContain('x-api-key');
    expect(init.headers.Authorization).toBe('ApsoApplication session');
    expect(init.credentials).toBe('omit');
    expect(init.redirect).toBe('error');
  }
});

test('[201.18] keeps the entity and query APIs unchanged when storage is added', () => {
  const first = createClient({ baseURL: root, apiKey: 'key' });
  const second = createClient({ baseURL: root, apiKey: 'key' });
  expect(second).toBe(first);
  expect(typeof first.from).toBe('function');
  expect(typeof first.entity).toBe('function');
  expect(first.storage).toBeInstanceOf(StorageClient);
});

test('[201.19] exports the storage types from the package entry point', () => {
  for (const value of [StorageClient, StorageBucket, StorageError, ApsoAuthError])
    expect(value).toBeDefined();
  // Emit declarations the way "npm run build" does, into a temporary directory.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const ts = require('typescript');
  const fs = require('fs');
  const os = require('os');
  const nodePath = require('path');
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'sdk-dts-'));
  try {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      nodePath.join(__dirname, '..', 'tsconfig.json'),
      { outDir: dir, declarationDir: dir, emitDeclarationOnly: true },
      { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
    );
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    const result = program.emit();
    expect(result.emitSkipped).toBe(false);
    expect(fs.existsSync(nodePath.join(dir, 'storage.d.ts'))).toBe(true);
    expect(fs.readFileSync(nodePath.join(dir, 'index.d.ts'), 'utf8')).toContain(
      "export * from './storage'",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

test('[201.20] compiles and runs the browser usage example from the issue', async () => {
  await example(apso, new File([new Uint8Array([0, 255, 128])], 'invoice.pdf'));
  const kinds = calls()
    .filter(([url]) => !url.includes('filter='))
    .map(([url, init]) => {
      const { pathname } = new URL(url);
      if (init.method === 'POST' && pathname.endsWith('/objects')) return 'upload';
      if (pathname.endsWith('/objects')) return 'list';
      return pathname.split('/').pop();
    });
  expect(kinds).toEqual(['upload', 'list', 'download', 'links', 'batch']);
});

test('[201.21] resolves a file name only by an exact match across filtered pages', async () => {
  let lists = 0;
  overrides.push((url) => {
    if (!url.includes('filter=')) return undefined;
    lists++;
    if (url.includes('filter=invoice.pdf') && !url.includes('cursor='))
      return page([object('invoice.pdf.old', OLD)], true, 'a+b');
    return undefined;
  });
  await bucket.download('invoice.pdf');
  expect(lists).toBe(2);
  expect(urls()[1]).toContain('filter=invoice.pdf');
  expect(urls()[1]).toContain('cursor=a%2Bb');
  expect(urls()[2]).toContain('/objects/' + OBJECT + '/versions/');

  request.mockClear();
  const missing = await bucket.download('missing.pdf').catch((e) => e);
  expect(missing).toBeInstanceOf(StorageError);
  expect(missing).toMatchObject({ status: 404, message: 'File not found' });

  request.mockClear();
  overrides.unshift((url) => (url.includes('filter=') ? json({ message: 'denied' }, 403) : undefined));
  const denied = await bucket.download('invoice.pdf').catch((e) => e);
  expect(denied).toBeInstanceOf(ApsoAuthError);
  expect(denied.status).toBe(403);
  expect(matching('/download')).toHaveLength(0);
});

test('[201.22] removes all versions, an empty list and more than 16 files', async () => {
  await bucket.remove([{ name: 'invoice.pdf', version: 'all' }]);
  expect(JSON.parse(String(matching('/batch')[0][1].body)).entries).toEqual([
    { operation: 'remove', objectId: OBJECT, version: 'all' },
  ]);

  request.mockClear();
  expect(await bucket.remove([])).toEqual([]);
  expect(request).not.toHaveBeenCalled();

  const names = Array.from({ length: 17 }, (_, i) => 'file' + i + '.pdf');
  names.forEach((name, i) => {
    known[name] = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
  });
  const results = await bucket.remove(names);
  const batches = matching('/batch');
  expect(batches.map(([, init]) => JSON.parse(String(init.body)).entries.length)).toEqual([16, 1]);
  expect(results.map((r) => r.index)).toEqual(names.map((_, i) => i));

  request.mockClear();
  let batch = 0;
  overrides.push((url) =>
    url.endsWith('/batch') && ++batch === 2 ? json({ message: 'unavailable' }, 503) : undefined,
  );
  const error = await bucket.remove(names).catch((e) => e);
  expect(error).toBeInstanceOf(StorageError);
  expect(error.status).toBe(503);
  expect(matching('/batch')).toHaveLength(2);
});

test('[201.23] sends a link request and a batch remove request only once when they fail', async () => {
  const retrying = createClient({ ...config, retry: true }).storage.from('invoices');
  overrides.push((url) => (url.endsWith('/links') ? json({ message: 'unavailable' }, 503) : undefined));
  const link = await retrying.createSignedUrl('invoice.pdf', 3600).catch((e) => e);
  expect(link).toBeInstanceOf(StorageError);
  expect(link.status).toBe(503);
  expect(matching('/links')).toHaveLength(1);

  request.mockClear();
  overrides = [
    (url) => {
      if (url.endsWith('/batch')) throw new TypeError('offline');
      return undefined;
    },
  ];
  const removal = await retrying.remove(['invoice.pdf']).catch((e) => e);
  expect(removal).toBeInstanceOf(StorageError);
  expect(removal.status).toBe(0);
  expect(matching('/batch')).toHaveLength(1);
});

test('[201.24] refuses a link from a client that has no platform user session', async () => {
  const application = createClient({
    baseURL: root,
    accessToken: token,
    storage: { path, buckets: { invoices: BUCKET } },
  }).storage.from('invoices');
  const error = await application.createSignedUrl('invoice.pdf', 3600).catch((e) => e);
  expect(error).toBeInstanceOf(ApsoAuthError);
  expect(error.status).toBe(401);
  expect(matching('/links')).toHaveLength(0);
  for (const [url, init] of calls()) {
    expect(url.endsWith('/links') && init.headers.Authorization === 'ApsoApplication session').toBe(false);
    expect(String(init.headers.Authorization).startsWith('Bearer ')).toBe(false);
  }
});

test('[201.25] sends no request when the caller aborts a download', async () => {
  const before = new AbortController();
  before.abort();
  const error = await bucket.download('invoice.pdf', { signal: before.signal }).catch((e) => e);
  expect(error).toBeInstanceOf(StorageError);
  expect(error).toMatchObject({ status: 0, message: 'Storage request aborted' });
  expect(request).not.toHaveBeenCalled();

  const during = new AbortController();
  overrides.push((url) => {
    if (url.includes('filter=')) during.abort();
    return undefined;
  });
  const late = await bucket.download('invoice.pdf', { signal: during.signal }).catch((e) => e);
  expect(late).toBeInstanceOf(StorageError);
  expect(matching('/download')).toHaveLength(0);
});
