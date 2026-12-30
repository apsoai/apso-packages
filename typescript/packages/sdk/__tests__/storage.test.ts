import { createClient } from '../src';

const root = 'https://example.org/api';
const path = '/workspaces/1/services/2/environments/dev/tenants/example/storage';
const objects = root + path + '/buckets/b/objects';
const file = {
  id: 'obj',
  name: 'invoice.pdf',
  versionId: 'current',
  size: 3,
  mimeType: 'application/pdf',
};
const page = { objects: [file], count: 1, hasMore: false, nextCursor: null };
const request = jest.fn();
const original = globalThis.fetch;
const token = jest.fn(() => 'session');
const apso = createClient({
  baseURL: root + '/',
  accessToken: token,
  retry: true,
  storage: { path, buckets: { invoices: 'b' }, linkAccessToken: () => 'operator' },
});
const bucket = apso.storage.from('invoices');
beforeEach(() => {
  globalThis.fetch = request.mockReset();
});
afterAll(() => {
  globalThis.fetch = original;
});
function reply(data: unknown, status = 200) {
  request.mockResolvedValueOnce(Response.json(data, { status }));
}

test('browser example uses the scoped contract and exact bytes', async () => {
  const bytes = Buffer.from([0, 255, 128]);
  reply({ object: file });
  reply(page);
  reply(page);
  request.mockResolvedValueOnce(new Response(bytes));
  reply(page);
  reply({ url: 'https://example.org/storage/links/sample', expiresIn: 3600 });
  reply(page);
  reply({
    results: [
      {
        index: 0,
        operation: 'remove',
        success: true,
        status: 200,
        objectId: file.id,
        versionId: file.versionId,
      },
    ],
  });
  await bucket.upload('invoice.pdf', new File([bytes], file.name, { type: file.mimeType }));
  await bucket.list();
  expect(Buffer.from(await bucket.download('invoice.pdf'))).toEqual(bytes);
  await bucket.createSignedUrl('invoice.pdf', 3600);
  await bucket.remove(['invoice.pdf']);
  const calls = request.mock.calls;
  expect(calls[0][0]).toBe(objects + '?name=invoice.pdf');
  expect(calls[0][1].headers).toMatchObject({
    Authorization: 'ApsoApplication session',
    'X-File-Size': '3',
    'X-File-Content-Type': file.mimeType,
    'X-Upload-Attempt-Id': expect.stringMatching(/^[a-f0-9-]{36}$/),
  });
  expect(calls[3][0]).toBe(objects + '/obj/versions/current/download');
  expect(calls[5][0]).toBe(objects + '/obj/links');
  expect(calls[5][1].headers.Authorization).toBe('Bearer operator');
  expect(JSON.parse(calls[5][1].body)).toEqual({ version: 'current', expiresIn: 3600 });
  expect(calls[7][0]).toBe(objects.replace('/objects', '/batch'));
  expect(JSON.parse(calls[7][1].body).entries).toEqual([
    { operation: 'remove', objectId: 'obj', version: 'current' },
  ]);
});

test('exact lookup follows cursors and supports older versions', async () => {
  reply({
    ...page,
    objects: [{ ...file, name: 'invoice.pdf.old' }],
    hasMore: true,
    nextCursor: 'a+b',
  });
  reply(page);
  reply({ versions: [], count: 0, hasMore: false, nextCursor: null });
  await bucket.listVersions(file.name, { limit: 2, cursor: 'x' });
  expect(request.mock.calls[1][0]).toContain('cursor=a%2Bb');
  expect(request.mock.calls[2][0]).toBe(objects + '/obj/versions?limit=2&cursor=x');
  reply(page);
  request.mockResolvedValueOnce(
    new Response(new Uint8Array([1]), { headers: { 'Content-Length': '2' } }),
  );
  await expect(bucket.download(file.name, { version: 'old' })).rejects.toThrow();
  expect(request.mock.calls[4][0]).toContain('/versions/old/download');
});

test.each([401, 403, 413, 503])('propagates %i without replay', async (status) => {
  reply({ message: 'blocked' }, status);
  await expect(bucket.upload(file.name, Buffer.alloc(0))).rejects.toMatchObject({ status });
  expect(request).toHaveBeenCalledTimes(1);
});
test('capacity and interrupted writes retain retry identity', async () => {
  const info = {
    code: 'STORAGE_CAPACITY_EXCEEDED',
    recoveryAction: 'retry_when_capacity_available',
  };
  reply(info, 409);
  await expect(bucket.upload(file.name, Buffer.alloc(1))).rejects.toMatchObject(info);
  request.mockRejectedValueOnce(new TypeError('offline'));
  await expect(bucket.upload(file.name, Buffer.alloc(1))).rejects.toMatchObject({
    attemptId: expect.any(String),
  });
  expect(request).toHaveBeenCalledTimes(2);
});
test('preserves input positions for invalid, missing and denied removals', async () => {
  reply({ ...page, objects: [] });
  reply(page);
  reply({
    results: [{ index: 0, operation: 'remove', success: false, status: 403, error: 'denied' }],
  });
  const results = await bucket.remove(['../bad', 'missing', file.name]);
  expect(results.map((r) => [r.index, r.status])).toEqual([
    [0, 400],
    [1, 404],
    [2, 403],
  ]);
});

test('Node application token alone authenticates every file operation', async () => {
  expect(typeof window).toBe('undefined');
  const server = createClient({ baseURL: root, storage: { path, applicationToken: 'sample' } });
  const files = server.storage.from('b');
  const bytes = Buffer.from([42, 0, 255, 128]).subarray(1);
  reply({ object: file });
  reply(page);
  reply(page);
  request.mockResolvedValueOnce(new Response(bytes));
  reply(page);
  reply({
    versions: [{ id: 'current', objectId: 'obj', size: 3, mimeType: file.mimeType }],
    count: 1,
    hasMore: false,
    nextCursor: null,
  });
  reply(page);
  reply({
    results: [
      {
        index: 0,
        operation: 'remove',
        success: true,
        status: 200,
        objectId: file.id,
        version: 'all',
      },
    ],
  });
  await files.upload(file.name, bytes);
  expect((await files.list()).objects).toEqual([file]);
  expect(Buffer.from(await files.download(file.name))).toEqual(bytes);
  expect((await files.listVersions(file.name)).versions[0].id).toBe('current');
  expect((await files.remove([{ name: file.name, version: 'all' }]))[0].success).toBe(true);
  expect(request).toHaveBeenCalledTimes(8);
  expect(Buffer.from(request.mock.calls[0][1].body)).toEqual(bytes);
  for (const [, options] of request.mock.calls) {
    expect(options.headers.Authorization).toBe('ApsoApplication sample');
    expect(options.credentials).toBe('omit');
    expect(options.headers).not.toHaveProperty('x-api-key');
  }
});

test('refreshes the session between requests and never replays a denied batch', async () => {
  token.mockReturnValueOnce('first').mockReturnValueOnce('second');
  reply(page);
  reply({ message: 'expired' }, 401);
  await expect(bucket.remove([file.name])).rejects.toMatchObject({
    name: 'ApsoAuthError',
    status: 401,
  });
  expect(request.mock.calls.map(([, options]) => options.headers.Authorization)).toEqual([
    'ApsoApplication first',
    'ApsoApplication second',
  ]);
});
