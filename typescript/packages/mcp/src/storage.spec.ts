import 'reflect-metadata';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { createServer, IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, request as httpRequest, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { inspect } from 'util';
import { Body, Controller, Get, INestApplication, Module, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApiProperty, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StorageError } from '@apso/sdk';
import { MCP_AUTH, MCP_STORAGE, McpAuth, McpStorage, McpStorageGrant, McpTool, mountMcp } from './index';

const BUCKET = '5f0c6f1e-2a4b-4c1d-9e3f-0a1b2c3d4e5f';
const CURRENT = '2a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d';
const OLDER = '9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f';
const LINK_URL = 'https://files.example.com/signed/abc123';
const GRANTS: McpStorageGrant[] = ['upload', 'write', 'list', 'download', 'remove'];
const STORAGE_TOOLS = ['delete_file', 'download_file', 'list_files', 'upload_file'];
const scopePath = (tenant: string) => `/workspaces/1/services/2/environments/staging/tenants/${tenant}/storage/buckets/${BUCKET}`;

/** Valid arguments for each storage tool. */
const VALID: Record<string, Record<string, unknown>> = {
  upload_file: { name: 'invoice.pdf', contentType: 'application/pdf', content: 'AP+A' },
  download_file: { name: 'invoice.pdf' },
  list_files: {},
  delete_file: { name: 'invoice.pdf' },
  create_file_link: { name: 'invoice.pdf' },
};

interface StoredFile {
  id: string;
  name: string;
  mimeType: string;
  /** Current version first. */
  versions: Array<{ id: string; bytes: Buffer }>;
}
interface Recorded {
  method: string;
  /** Path and query after the "/api" base path. */
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
type Reply = { status?: number; body: unknown };

/** A storage API on 127.0.0.1 that records requests and keeps the files of each tenant. */
class StubStorage {
  requests: Recorded[] = [];
  files: Record<string, StoredFile[]> = {};
  /** Answers a request in place of the stub, when it returns a reply. */
  override?: (request: Recorded) => Reply | undefined | Promise<Reply | undefined>;
  baseURL = '';
  private server!: Server;

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseURL = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/`;
  }
  stop() {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(resolve));
  }
  reset() {
    this.requests = [];
    this.files = {};
    this.override = undefined;
  }
  seed(tenant: string, name: string, versions = [CURRENT], id = 'object-1', bytes = Buffer.from([0, 255, 128])) {
    const file = { id, name, mimeType: 'application/pdf', versions: versions.map((version) => ({ id: version, bytes })) };
    (this.files[tenant] ??= []).push(file);
    return file;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    if (!req.url?.startsWith('/api/')) return send(404, { message: 'Outside the base path' });
    const request = { method: req.method!, url: req.url.slice(4), headers: req.headers, body: Buffer.concat(chunks) };
    this.requests.push(request);
    const reply = await this.override?.(request);
    if (reply) return send(reply.status ?? 200, reply.body);

    const url = new URL(request.url, 'http://stub');
    const [, tenant, route] = /\/tenants\/([^/]+)\/storage\/buckets\/[^/]+(\/.*)$/.exec(url.pathname) ?? [];
    const files = (this.files[tenant] ??= []);
    if (route === '/objects' && request.method === 'POST') {
      const name = url.searchParams.get('name')!;
      const version = { id: CURRENT, bytes: request.body };
      const file = { id: 'object-1', name, mimeType: String(req.headers['x-file-content-type']), versions: [version] };
      files.push(file);
      return send(201, { object: { id: file.id, name, versionId: version.id, size: version.bytes.length, mimeType: file.mimeType } });
    }
    if (route === '/objects') {
      const objects = files
        .filter((file) => file.name.includes(url.searchParams.get('filter') ?? ''))
        .map((file) => ({ id: file.id, name: file.name, versionId: file.versions[0].id, size: file.versions[0].bytes.length, mimeType: file.mimeType }));
      return send(200, { objects, count: objects.length, hasMore: false, nextCursor: null });
    }
    if (route === '/batch') {
      const results = JSON.parse(request.body.toString()).entries.map((entry: any, index: number) => {
        const file = files.find((candidate) => candidate.id === entry.objectId)!;
        file.versions = entry.version === 'all' ? [] : file.versions.filter((version) => version.id !== entry.version);
        if (file.versions.length === 0) files.splice(files.indexOf(file), 1);
        const removed = entry.version === 'all' ? { version: 'all' } : { versionId: entry.version };
        return { index, operation: 'remove', status: 200, success: true, objectId: entry.objectId, ...removed };
      });
      return send(200, { results });
    }
    if (request.method === 'POST' && files.some((file) => route === `/objects/${file.id}/links`)) {
      return send(200, { url: LINK_URL, expiresIn: JSON.parse(request.body.toString()).expiresIn });
    }
    const [, id, versionId] = /^\/objects\/([^/]+)\/versions\/([^/]+)\/download$/.exec(route ?? '') ?? [];
    const version = files.find((file) => file.id === id)?.versions.find((candidate) => candidate.id === versionId);
    return version ? send(200, version.bytes) : send(404, { message: 'Not found' });
  }
}

class PublishDto {
  @ApiProperty()
  title!: string;
}

@Controller('notes')
class NotesController {
  @Get()
  @McpTool({ name: 'list_notes' })
  list() {
    return [];
  }

  @Post(':id/publish')
  @McpTool({ name: 'publish_note' })
  publish(@Param('id') id: string, @Body() dto: PublishDto) {
    return { id, title: dto.title };
  }
}

@Controller('clash')
class ClashController {
  @Get()
  @McpTool({ name: 'upload_file' })
  clash() {
    return null;
  }
}

/** Request headers that the route of HeadersController received. */
const routeHeaders: IncomingHttpHeaders[] = [];

@Controller('headers')
class HeadersController {
  @Get()
  @McpTool({ name: 'list_notes' })
  list(@Req() req: IncomingMessage) {
    routeHeaders.push({ ...req.headers });
    return [];
  }
}

@Controller('link-clash')
class LinkClashController {
  @Get()
  @McpTool({ name: 'create_file_link' })
  clash() {
    return null;
  }
}

describe('@apso/mcp storage tools', () => {
  const stub = new StubStorage();
  const apps: INestApplication[] = [];
  const applicationToken = jest.fn();

  beforeAll(() => stub.start());
  afterAll(() => stub.stop());
  beforeEach(() => {
    stub.reset();
    applicationToken.mockReset().mockImplementation(async (caller: { tenant: string }) => `app-${caller.tenant}`);
  });
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  const authFor = (claims: Record<string, unknown>): McpAuth => ({
    authorizationServers: ['https://login.example.com/'],
    verify: async (req) => {
      const verified = claims[req.headers.authorization ?? ''];
      if (!verified) throw new UnauthorizedException();
      return verified;
    },
  });
  const good = authFor({ 'Bearer good': { tenant: 'acme', grants: GRANTS } });
  const storage = (changes: object = {}): McpStorage => ({
    baseURL: stub.baseURL,
    workspace: '1',
    service: '2',
    environment: 'staging',
    bucket: BUCKET,
    caller: (claims) => claims as any,
    applicationToken,
    ...changes,
  });

  interface Setup {
    controllers?: any[];
    providers?: any[];
    auth?: McpAuth;
    internal?: McpAuth;
    storage?: McpStorage;
    allowedOrigins?: string[];
    before?: (req: any, res: any, next: () => void) => void;
  }
  const create = async ({ controllers = [], providers = [], before, ...options }: Setup) => {
    @Module({ controllers, providers })
    class StorageModule {}
    const app = await NestFactory.create(StorageModule, { logger: false });
    apps.push(app);
    if (before) app.use(before);
    return { app, mount: () => mountMcp(app, SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('files').build()), options) };
  };
  const boot = async (setup: Setup = {}) => {
    const { app, mount } = await create({ auth: good, storage: storage(), ...setup });
    mount();
    // The IPv4 address only: a port that is free on "::" can belong to another process on 127.0.0.1.
    await app.listen(0, '127.0.0.1');
    return `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/mcp`;
  };
  const connect = async (url: string, headers: Record<string, string> = { authorization: 'Bearer good' }) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown> = VALID[name]) => {
    const result: any = await client.callTool({ name, arguments: args });
    expect(result.content).toHaveLength(1);
    return { isError: Boolean(result.isError), text: result.content[0].text as string, json: () => JSON.parse(result.content[0].text) };
  };
  const expectError = (result: Awaited<ReturnType<typeof call>>, body: object) => {
    expect(result.json()).toEqual(body);
    expect(result.isError).toBe(true);
  };
  const batches = () => stub.requests.filter((request) => request.url.endsWith('/batch')).map((request) => JSON.parse(request.body.toString()));

  test('[205.1] uploads a file and downloads identical bytes through the storage tools', async () => {
    const client = await connect(await boot());
    const uploaded = await call(client, 'upload_file');
    expect(stub.requests).toHaveLength(1);
    const [request] = stub.requests;
    expect(request.method).toBe('POST');
    expect(request.url).toBe(`${scopePath('acme')}/objects?name=invoice.pdf`);
    expect(request.headers.authorization).toBe('ApsoApplication app-acme');
    expect(request.headers['x-file-content-type']).toBe('application/pdf');
    expect(request.headers['x-file-size']).toBe('3');
    expect([...request.body]).toEqual([0, 255, 128]);
    expect(uploaded.isError).toBe(false);
    expect(uploaded.json()).toMatchObject({ id: 'object-1', name: 'invoice.pdf', versionId: CURRENT });

    const downloaded = await call(client, 'download_file');
    expect(downloaded.isError).toBe(false);
    expect(downloaded.json()).toEqual({ name: 'invoice.pdf', size: 3, content: 'AP+A' });
  });

  test('[205.2] lists the files in the provisioned bucket page by page', async () => {
    const object = (id: string) => ({ id, name: `inv-${id}.pdf`, versionId: CURRENT, size: 3, mimeType: 'application/pdf' });
    const pages = [
      { objects: [object('1')], count: 1, hasMore: true, nextCursor: 'a+b' },
      { objects: [object('2')], count: 1, hasMore: false, nextCursor: null },
    ];
    stub.override = () => ({ body: pages[stub.requests.length - 1] });
    const client = await connect(await boot());
    const first = await call(client, 'list_files', { limit: 1, filter: 'inv' });
    const second = await call(client, 'list_files', { limit: 1, filter: 'inv', cursor: 'a+b' });
    expect(stub.requests.map((request) => request.url)).toEqual([
      `${scopePath('acme')}/objects?limit=1&filter=inv`,
      `${scopePath('acme')}/objects?limit=1&cursor=a%2Bb&filter=inv`,
    ]);
    expect([first.json(), second.json()]).toEqual(pages);
    expect([first.isError, second.isError]).toEqual([false, false]);
  });

  test.each([
    ['upload_file', 'upload'],
    ['upload_file', 'write'],
    ['download_file', 'download'],
    ['list_files', 'list'],
    ['delete_file', 'remove'],
  ])('[205.3] rejects %s for a caller without the grant %s', async (tool, grant) => {
    stub.seed('acme', 'invoice.pdf');
    const auth = authFor({ 'Bearer good': { tenant: 'acme', grants: GRANTS.filter((candidate) => candidate !== grant) } });
    const result = await call(await connect(await boot({ auth })), tool);
    expectError(result, { status: 403, message: `Missing storage grant: ${grant}` });
    expect(stub.requests).toHaveLength(0);
    expect(applicationToken).not.toHaveBeenCalled();
  });

  test('[205.4] ignores tenant, workspace, service, environment and bucket values in tool arguments', async () => {
    const client = await connect(await boot());
    const scope = { tenant: 'globex', workspace: '9', service: '9', environment: 'production', bucket: 'other' };
    for (const tool of ['upload_file', 'download_file', 'list_files', 'delete_file']) {
      const before = stub.requests.length;
      expect((await call(client, tool, { ...VALID[tool], ...scope })).isError).toBe(false);
      expect(stub.requests.length).toBeGreaterThan(before);
    }
    for (const request of stub.requests) expect(request.url.startsWith(`${scopePath('acme')}/`)).toBe(true);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(4);
    for (const tool of tools) {
      for (const field of Object.keys(scope)) expect(tool.inputSchema.properties).not.toHaveProperty(field);
    }
  });

  test('[205.5] keeps each request in the tenant of its verified caller', async () => {
    stub.seed('acme', 'invoice.pdf');
    const url = await boot({
      auth: authFor({ 'Bearer good': { tenant: 'acme', grants: GRANTS }, 'Bearer other': { tenant: 'globex', grants: GRANTS } }),
    });
    const acme = await connect(url);
    const globex = await connect(url, { authorization: 'Bearer other' });

    // Holds the first request until the second one arrives, so the calls overlap.
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    stub.override = async () => {
      if (stub.requests.length === 2) release();
      await both;
      return undefined;
    };
    const [acmeList, globexList] = await Promise.all([call(acme, 'list_files'), call(globex, 'list_files')]);
    stub.override = undefined;
    const seen = Object.fromEntries(stub.requests.map((request) => [request.url, request.headers.authorization]));
    expect(seen).toEqual({
      [`${scopePath('acme')}/objects`]: 'ApsoApplication app-acme',
      [`${scopePath('globex')}/objects`]: 'ApsoApplication app-globex',
    });
    expect(acmeList.json().objects.map((object: any) => object.name)).toEqual(['invoice.pdf']);
    expect(globexList.json().objects).toEqual([]);

    expectError(await call(globex, 'download_file'), { status: 404, message: 'File not found' });
  });

  const invalidCallers: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['tenant ""', { tenant: '', grants: GRANTS }],
    ['tenant ".."', { tenant: '..', grants: GRANTS }],
    ['no tenant field', { grants: GRANTS }],
    ['grants "all"', { tenant: 'acme', grants: 'all' }],
    ['tenant "acme/storage/../x"', { tenant: 'acme/storage/../x', grants: GRANTS }],
  ];
  test.each(invalidCallers)('[205.6] rejects a caller whose verified claims map to %s', async (_, mapped) => {
    const client = await connect(await boot({ storage: storage({ caller: () => mapped }) }));
    expectError(await call(client, 'list_files'), { status: 403, message: 'No storage access for this caller' });
    expect(stub.requests).toHaveLength(0);
  });

  test('[205.7] returns the status, code and message of a StorageError in the tool result', async () => {
    const refusal = { code: 'STORAGE_CAPACITY_EXCEEDED', message: 'Storage capacity exceeded' };
    stub.override = () => ({ status: 409, body: refusal });
    const client = await connect(await boot());
    expectError(await call(client, 'upload_file', { name: 'invoice.pdf', content: 'AP+A' }), { status: 409, ...refusal });
    expect(stub.requests).toHaveLength(1);
  });

  test('[205.8] returns a storage refusal as a tool error', async () => {
    const client = await connect(await boot());
    stub.override = () => ({ status: 403, body: { message: 'Storage operation denied' } });
    expectError(await call(client, 'list_files'), { status: 403, message: 'Storage operation denied' });

    stub.seed('acme', 'invoice.pdf');
    stub.override = ({ url }) =>
      url.endsWith('/batch')
        ? { body: { results: [{ index: 0, operation: 'remove', success: false, status: 409, error: 'Storage conflict' }] } }
        : undefined;
    expectError(await call(client, 'delete_file'), { status: 409, message: 'Storage conflict' });
  });

  test('[205.9] deletes only the selected file version', async () => {
    const file = stub.seed('acme', 'invoice.pdf', [CURRENT, OLDER]);
    const client = await connect(await boot());
    const result = await call(client, 'delete_file', { name: 'invoice.pdf', version: OLDER });
    expect(result.isError).toBe(false);
    expect(result.json()).toMatchObject({ success: true, versionId: OLDER });
    expect(batches()).toEqual([{ entries: [{ operation: 'remove', objectId: file.id, version: OLDER }] }]);
    expect(stub.files.acme[0].versions.map((version) => version.id)).toEqual([CURRENT]);
  });

  test('[205.10] deletes the complete file when the caller gives no version', async () => {
    const file = stub.seed('acme', 'invoice.pdf', [CURRENT, OLDER]);
    const client = await connect(await boot());
    expect((await call(client, 'delete_file')).isError).toBe(false);
    expect(batches()).toEqual([{ entries: [{ operation: 'remove', objectId: file.id, version: 'all' }] }]);
    expect((await call(client, 'list_files')).json().objects).toEqual([]);
  });

  const invalidArguments: Array<[string, Record<string, unknown>, string]> = [
    ['upload_file', { content: 'AP+A' }, 'name'],
    ['upload_file', { name: 'a.txt', content: 'not base64!' }, 'content'],
    ['upload_file', { name: 'a.txt' }, 'content'],
    ['upload_file', { name: 'a.txt', content: 'AP+A', contentType: 'a\r\nb' }, 'contentType'],
    ['download_file', { name: 7 }, 'name'],
    ['download_file', { name: '' }, 'name'],
    ['list_files', { limit: 0 }, 'limit'],
    ['list_files', { limit: 1.5 }, 'limit'],
    ['list_files', { limit: 1001 }, 'limit'],
    ['list_files', { cursor: 7 }, 'cursor'],
    ['delete_file', { name: 'a.txt', version: '' }, 'version'],
    ['delete_file', { name: 'a.txt', version: 'all' }, 'version'],
    // A null version is an error, so it can never delete the complete file.
    ['delete_file', { name: 'a.txt', version: null }, 'version'],
  ];
  test.each(invalidArguments)('[205.11] rejects %s with %j before a storage request', async (tool, args, field) => {
    const result = await call(await connect(await boot()), tool, args);
    expect(result.isError).toBe(true);
    expect(result.json()).toEqual({ status: 400, message: expect.stringMatching(new RegExp(`^${field} `)) });
    expect(stub.requests).toHaveLength(0);
  });

  test('[205.12] registers no storage tool when the storage configuration is absent', async () => {
    const absent = { storage: undefined, providers: [{ provide: MCP_STORAGE, useFactory: () => undefined }] };
    const client = await connect(await boot({ ...absent, controllers: [NotesController] }));
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['list_notes', 'publish_note']);
    const result = await call(client, 'upload_file');
    expect(result).toMatchObject({ isError: true, text: 'Unknown tool upload_file' });

    const response = await fetch(await boot(absent), { method: 'POST' });
    expect(response.status).toBe(404);
  });

  test('[205.13] serves the storage tools next to the route tools and in an app with no marked route', async () => {
    const provided = {
      auth: undefined,
      storage: undefined,
      providers: [
        { provide: MCP_AUTH, useValue: good },
        { provide: MCP_STORAGE, useFactory: () => storage() },
      ],
    };
    const { tools } = await (await connect(await boot({ ...provided, controllers: [NotesController] }))).listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...STORAGE_TOOLS, 'list_notes', 'publish_note'].sort());
    const hints = (name: string) => tools.find((tool) => tool.name === name)!.annotations;
    for (const name of ['list_files', 'download_file']) expect(hints(name)).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    for (const name of ['upload_file', 'delete_file']) expect(hints(name)).toMatchObject({ readOnlyHint: false, destructiveHint: true });

    const alone = await (await connect(await boot(provided))).listTools();
    expect(alone.tools.map((tool) => tool.name).sort()).toEqual(STORAGE_TOOLS);
  });

  const unsafeSetups: Array<[string, () => Setup, string]> = [
    ['no McpAuth on any address', () => ({ auth: undefined }), 'MCP_AUTH or MCP_INTERNAL_AUTH'],
    ['service ".."', () => ({ storage: storage({ service: '..' }) }), 'service'],
    ['no workspace value', () => ({ storage: storage({ workspace: undefined }) }), 'workspace'],
    ['baseURL "not a url"', () => ({ storage: storage({ baseURL: 'not a url' }) }), 'baseURL'],
    ['baseURL "ftp://files.example"', () => ({ storage: storage({ baseURL: 'ftp://files.example' }) }), 'baseURL'],
    ['an empty bucket', () => ({ storage: storage({ bucket: '' }) }), 'bucket'],
    ['a marked route with the name upload_file', () => ({ controllers: [ClashController] }), 'already named "upload_file"'],
  ];
  test.each(unsafeSetups)('[205.14] stops startup with %s', async (_, setup, text) => {
    const { mount } = await create({ auth: good, storage: storage(), ...setup() });
    expect(mount).toThrow(text);
  });

  test('[205.15] hides an unexpected callback error from the caller', async () => {
    const failure = { status: 500, message: 'Storage request failed' };
    const secret = () => {
      throw new Error('key secret-pem is invalid');
    };
    applicationToken.mockImplementation(secret);
    const client = await connect(await boot());
    const result = await call(client, 'list_files');
    expectError(result, failure);
    expect(result.text).not.toContain('secret-pem');

    const mapped = await call(await connect(await boot({ storage: storage({ caller: secret }) })), 'list_files');
    expectError(mapped, failure);
    expect(mapped.text).not.toContain('secret-pem');

    // A token that is not text is a fault of the service, not a missing sign-in.
    applicationToken.mockReset().mockResolvedValue(undefined);
    expectError(await call(client, 'list_files'), failure);
    expect(stub.requests).toHaveLength(0);

    applicationToken.mockReset().mockResolvedValue('app-acme');
    stub.seed('acme', 'invoice.pdf');
    stub.override = ({ url }) => (url.endsWith('/batch') ? { body: { results: [] } } : undefined);
    expectError(await call(client, 'delete_file'), failure);
    expect(batches()).toHaveLength(1);
  });

  test('[205.16] exports the storage types from the package entry point', () => {
    const pkgDir = path.resolve(__dirname, '..');
    const packages = path.resolve(pkgDir, '..');
    const modules = path.resolve(packages, '..', 'node_modules');
    const tsc = (project: string) => {
      try {
        execFileSync(process.execPath, [path.join(modules, 'typescript', 'bin', 'tsc'), '-p', project], { stdio: 'pipe' });
      } catch (error: any) {
        throw new Error(String(error.stdout));
      }
    };
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apso-mcp-storage-dts-')));
    try {
      // Declarations from the current source. No package needs a build first.
      const build = path.join(tmp, 'tsconfig.build.json');
      fs.writeFileSync(
        build,
        JSON.stringify({
          extends: path.join(pkgDir, 'tsconfig.json'),
          compilerOptions: {
            rootDir: packages,
            outDir: path.join(tmp, 'out'),
            tsBuildInfoFile: null,
            declarationMap: false,
            sourceMap: false,
            emitDeclarationOnly: true,
            lib: ['ES2021', 'DOM'], // for the SDK source only
            typeRoots: [path.join(modules, '@types')],
            types: ['node', path.join(modules, 'reflect-metadata')],
            paths: { '@apso/sdk': [path.join(packages, 'sdk', 'src', 'index.ts')] },
          },
          include: [],
          files: [path.join(pkgDir, 'src', 'index.ts')],
        }),
      );
      tsc(build);

      // The consumer has every workspace module except @nestjs/swagger and @apso/*.
      const consumerModules = path.join(tmp, 'node_modules');
      fs.mkdirSync(path.join(consumerModules, '@nestjs'), { recursive: true });
      for (const entry of fs.readdirSync(modules)) {
        if (entry !== '@apso' && entry !== '@nestjs') fs.symlinkSync(path.join(modules, entry), path.join(consumerModules, entry));
      }
      for (const entry of fs.readdirSync(path.join(modules, '@nestjs'))) {
        if (entry !== 'swagger') fs.symlinkSync(path.join(modules, '@nestjs', entry), path.join(consumerModules, '@nestjs', entry));
      }
      const installed = path.join(consumerModules, '@apso', 'mcp');
      fs.cpSync(path.join(tmp, 'out', 'mcp', 'src'), path.join(installed, 'dist'), { recursive: true });
      fs.copyFileSync(path.join(pkgDir, 'package.json'), path.join(installed, 'package.json'));

      fs.writeFileSync(
        path.join(tmp, 'consumer.ts'),
        `import {
  MCP_STORAGE, McpOptions, McpStorage, McpStorageAccess, McpStorageAccessRequest, McpStorageCaller, McpStorageGrant, McpStorageOperation,
} from '@apso/mcp';
const grants: McpStorageGrant[] = ['upload', 'write', 'list', 'download', 'remove'];
const caller: McpStorageCaller = { tenant: 'acme', grants };
const storage: McpStorage = {
  baseURL: 'https://api.example.com', workspace: '1', service: '2', environment: 'staging', bucket: 'files',
  caller: () => caller,
  applicationToken: async ({ tenant }) => tenant,
};
export const options: McpOptions = { storage };
export const provider = { provide: MCP_STORAGE, useValue: storage };
export const operations: McpStorageOperation[] = ['upload', 'download', 'list', 'remove'];
const access = ({ claims, operation, name }: McpStorageAccessRequest): McpStorageAccess => {
  const sub = (claims as { sub?: unknown } | undefined)?.sub;
  if (typeof sub !== 'string' || sub === '' || sub.includes('/')) return { allow: false, message: 'No file access for this user' };
  if (operation === 'list') return { allow: true, prefix: sub };
  return name.startsWith(sub + '/') ? { allow: true } : { allow: false, message: 'Use your own folder' };
};
export const limited: McpStorage = { ...storage, tenant: 'default', caller: () => ({ grants }), access };
`,
      );
      const consumer = path.join(tmp, 'tsconfig.json');
      fs.writeFileSync(
        consumer,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2020',
            lib: ['ES2020'],
            module: 'commonjs',
            moduleResolution: 'node',
            strict: true,
            skipLibCheck: false,
            noEmit: true,
            types: ['node'],
          },
          files: ['consumer.ts'],
        }),
      );
      tsc(consumer);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60000);

  test('[205.17] sends no credential of the MCP request to the storage API', async () => {
    const headers = { authorization: 'Bearer good', cookie: 'session=abc', 'x-api-key': 'sk_test' };
    const client = await connect(await boot(), headers);
    for (const tool of ['upload_file', 'download_file', 'list_files', 'delete_file']) expect((await call(client, tool)).isError).toBe(false);
    expect(stub.requests.length).toBeGreaterThanOrEqual(4);
    for (const request of stub.requests) {
      expect(request.headers).not.toHaveProperty('cookie');
      expect(request.headers).not.toHaveProperty('x-api-key');
      expect(request.headers.authorization).toBe('ApsoApplication app-acme');
    }
  });

  test('[205.18] names the storage tool on the MCP request for the audit log', async () => {
    stub.seed('acme', 'invoice.pdf');
    const seen: any[] = [];
    const url = await boot({
      auth: authFor({ 'Bearer good': { tenant: 'acme', grants: GRANTS, clientId: 'claude-web' } }),
      before: (req, res, next) => {
        req.apso = { caller: { type: 'user' } };
        res.on('finish', () => seen.push(req.apso));
        next();
      },
    });
    const client = await connect(url);
    await call(client, 'delete_file');
    expect(seen.filter((apso) => apso.mcp)).toEqual([{ caller: { type: 'user' }, mcp: { tool: 'delete_file', clientId: 'claude-web' } }]);
  });

  // Scenarios of issues 206 and 211. The operator sends a user token and a platform session to /mcp.
  const LINK_TOOLS = [...STORAGE_TOOLS, 'create_file_link'].sort();
  const SESSION = 'operator-session';
  const NO_SESSION = { status: 401, message: 'A platform user session is required to issue links' };
  const withSession = (session = SESSION, authorization = 'Bearer good') => ({ authorization, 'x-apso-operator-token': session });
  const connectOperator = async (setup: Setup = {}) => connect(await boot(setup), withSession());
  const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name).sort();
  const links = () => stub.requests.filter((request) => request.url.endsWith('/links'));
  const linkBodies = () => links().map((request) => JSON.parse(request.body.toString()));
  const refuseLinks = (reply: Reply) => {
    stub.override = ({ url }) => (url.endsWith('/links') ? reply : undefined);
  };

  /** Records each write to stdout, stderr and the console methods while run is active. */
  const recordWrites = async (run: () => Promise<void>) => {
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir'] as const;
    const spies: jest.SpyInstance[] = [
      jest.spyOn(process.stdout, 'write').mockReturnValue(true),
      jest.spyOn(process.stderr, 'write').mockReturnValue(true),
      ...methods.map((method) => jest.spyOn(console, method).mockImplementation(() => undefined)),
    ];
    try {
      await run();
      return spies.flatMap((spy) => spy.mock.calls.flat()).map((value) => (typeof value === 'string' ? value : inspect(value))).join('\n');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };

  test('[206.1] creates a file link with the credential of the operator', async () => {
    stub.seed('acme', 'invoice.pdf');
    const result = await call(await connectOperator(), 'create_file_link');
    expect(links()).toHaveLength(1);
    const [request] = links();
    expect(request.method).toBe('POST');
    expect(request.url).toBe(`${scopePath('acme')}/objects/object-1/links`);
    expect(request.headers.authorization).toBe(`Bearer ${SESSION}`);
    expect(linkBodies()).toEqual([{ version: CURRENT, expiresIn: 3600 }]);
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ url: LINK_URL, expiresIn: 3600 });
  });

  test('[206.2] creates a link for a selected file version', async () => {
    stub.seed('acme', 'invoice.pdf', [CURRENT, OLDER]);
    const result = await call(await connectOperator(), 'create_file_link', { name: 'invoice.pdf', version: OLDER, expiresIn: 600 });
    expect(linkBodies()).toEqual([{ version: OLDER, expiresIn: 600 }]);
    expect(result.isError).toBe(false);
    expect(result.json().expiresIn).toBe(600);
  });

  test.each([
    [401, 'Invalid or expired session'],
    [403, 'Storage operation denied'],
  ])('[206.4] returns no link when the platform refuses the operator with %i', async (status, message) => {
    stub.seed('acme', 'invoice.pdf');
    refuseLinks({ status, body: { message } });
    expectError(await call(await connectOperator(), 'create_file_link'), { status, message });
    expect(links()).toHaveLength(1);
  });

  test('[206.7] ignores scope values in the arguments of create_file_link', async () => {
    stub.seed('acme', 'invoice.pdf');
    const client = await connectOperator();
    const scope = { tenant: 'globex', workspace: '9', service: '9', environment: 'production', bucket: 'other' };
    expect((await call(client, 'create_file_link', { name: 'invoice.pdf', ...scope })).isError).toBe(false);
    expect(links()).toHaveLength(1);
    for (const request of stub.requests) expect(request.url.startsWith(`${scopePath('acme')}/`)).toBe(true);
    const tool = (await client.listTools()).tools.find(({ name }) => name === 'create_file_link')!;
    expect(Object.keys(tool.inputSchema.properties!).sort()).toEqual(['expiresIn', 'name', 'version']);
  });

  test('[206.8] keeps the credential of each operator in its own request', async () => {
    stub.seed('acme', 'invoice.pdf');
    stub.seed('globex', 'invoice.pdf');
    const config = Object.freeze(storage());
    const before = { ...config };
    const url = await boot({
      storage: config,
      auth: authFor({ 'Bearer good': { tenant: 'acme', grants: GRANTS }, 'Bearer other': { tenant: 'globex', grants: GRANTS } }),
    });
    const acme = await connect(url, withSession());
    const globex = await connect(url, withSession('operator-session-2', 'Bearer other'));

    // Holds the first request until the second one arrives, so the calls overlap.
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    stub.override = async () => {
      if (stub.requests.length === 2) release();
      await both;
      return undefined;
    };
    const results = await Promise.all([call(acme, 'create_file_link'), call(globex, 'create_file_link')]);
    expect(results.map((result) => result.isError)).toEqual([false, false]);
    const seen = stub.requests.map((request) => [request.url.split('?')[0], request.headers.authorization]);
    expect(seen).toHaveLength(4);
    expect(Object.fromEntries(seen)).toEqual({
      [`${scopePath('acme')}/objects`]: 'ApsoApplication app-acme',
      [`${scopePath('globex')}/objects`]: 'ApsoApplication app-globex',
      [`${scopePath('acme')}/objects/object-1/links`]: 'Bearer operator-session',
      [`${scopePath('globex')}/objects/object-1/links`]: 'Bearer operator-session-2',
    });
    expect(config).toEqual(before);
  });

  test('[206.9] returns the status, code and message of a StorageError in the link result', async () => {
    stub.seed('acme', 'invoice.pdf');
    const failure = { code: 'STORAGE_UNAVAILABLE', message: 'Storage unavailable' };
    refuseLinks({ status: 503, body: failure });
    const client = await connectOperator();
    expectError(await call(client, 'create_file_link'), { status: 503, ...failure });
    expect(links()).toHaveLength(1);
    expectError(await call(client, 'create_file_link', { name: 'missing.pdf' }), { status: 404, message: 'File not found' });
    expect(links()).toHaveLength(1);
  });

  const invalidLinks: Array<[Record<string, unknown>, string]> = [
    [{}, 'name'],
    [{ name: 'a.txt', version: 'all' }, 'version'],
    [{ name: 'a.txt', version: null }, 'version'],
    [{ name: 'a.txt', expiresIn: null }, 'expiresIn'],
    [{ name: 'a.txt', expiresIn: 0 }, 'expiresIn'],
    [{ name: 'a.txt', expiresIn: 1.5 }, 'expiresIn'],
    [{ name: 'a.txt', expiresIn: 604801 }, 'expiresIn'],
    [{ name: 'a.txt', expiresIn: '600' }, 'expiresIn'],
  ];
  test.each(invalidLinks)('[206.10] rejects create_file_link with %j before a storage request', async (args, field) => {
    stub.seed('acme', 'a.txt');
    const result = await call(await connectOperator(), 'create_file_link', args);
    expect(result.isError).toBe(true);
    expect(result.json()).toEqual({ status: 400, message: expect.stringMatching(new RegExp(`^${field} `)) });
    expect(stub.requests).toHaveLength(0);
  });

  test('[206.11] rejects a link call from a caller without the download grant', async () => {
    stub.seed('acme', 'invoice.pdf');
    const auth = authFor({ 'Bearer good': { tenant: 'acme', grants: GRANTS.filter((grant) => grant !== 'download') } });
    const refusal = { status: 403, message: 'Missing storage grant: download' };
    const url = await boot({ auth });
    expectError(await call(await connect(url, withSession()), 'create_file_link'), refusal);
    // The grant check comes before the check of the operator session.
    expectError(await call(await connect(url), 'create_file_link'), refusal);
    expect(stub.requests).toHaveLength(0);
  });

  test('[206.12] keeps the link and the credential out of the logs', async () => {
    stub.seed('acme', 'invoice.pdf');
    const client = await connectOperator();
    const results: Array<Awaited<ReturnType<typeof call>>> = [];
    const written = await recordWrites(async () => {
      for (const status of [200, 401, 403, 503]) {
        stub.override = undefined;
        if (status !== 200) refuseLinks({ status, body: { message: 'Refused' } });
        results.push(await call(client, 'create_file_link'));
      }
    });
    expect(results.map((result) => (result.isError ? result.json().status : 200))).toEqual([200, 401, 403, 503]);
    expect(links()).toHaveLength(4);
    expect(written).not.toContain('operator');
    expect(written).not.toContain(LINK_URL);
    for (const result of results) expect(result.text).not.toContain('operator');
  });

  test('[206.13] keeps the four file tools and consumers without storage the same', async () => {
    const client = await connectOperator();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(LINK_TOOLS);
    expect(tools.find((tool) => tool.name === 'create_file_link')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    for (const tool of ['upload_file', 'download_file', 'list_files', 'delete_file']) {
      const before = stub.requests.length;
      expect((await call(client, tool)).isError).toBe(false);
      expect(stub.requests.length).toBeGreaterThan(before);
    }
    for (const request of stub.requests) expect(request.headers.authorization).toBe('ApsoApplication app-acme');

    const plain = await connectOperator({ storage: undefined, controllers: [NotesController] });
    expect(await toolNames(plain)).toEqual(['list_notes', 'publish_note']);
  });

  test('[206.15] names create_file_link on the MCP request for the audit log', async () => {
    stub.seed('acme', 'invoice.pdf');
    const seen: any[] = [];
    const client = await connectOperator({
      auth: authFor({ 'Bearer good': { tenant: 'acme', grants: GRANTS, clientId: 'ops-agent' } }),
      before: (req, res, next) => {
        res.on('finish', () => seen.push(req.apso));
        next();
      },
    });
    await call(client, 'create_file_link');
    // The complete object, so a credential on req.apso fails the test.
    expect(seen.filter((apso) => apso?.mcp)).toEqual([{ mcp: { tool: 'create_file_link', clientId: 'ops-agent' } }]);
  });

  test.each([1, 604800])('[206.16] accepts a link lifetime of %i seconds', async (expiresIn) => {
    stub.seed('acme', 'invoice.pdf');
    const result = await call(await connectOperator(), 'create_file_link', { name: 'invoice.pdf', expiresIn });
    expect(linkBodies()).toEqual([{ version: CURRENT, expiresIn }]);
    expect(result.isError).toBe(false);
    expect(result.json().expiresIn).toBe(expiresIn);
  });

  /**
   * Sends one JSON-RPC request with http.request, which sends an array value as separate headers.
   * fetch joins the values before it sends them.
   */
  const post = (url: string, headers: OutgoingHttpHeaders, method: string, params: object = {}) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const request = httpRequest(
        url,
        { method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers } },
        async (response) => {
          let text = '';
          for await (const chunk of response) text += chunk;
          resolve({ status: response.statusCode!, body: JSON.parse(text) });
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    });
  const listed = ({ body }: { body: any }) => body.result.tools.map((tool: any) => tool.name).sort();
  const LINK_CALL = { name: 'create_file_link', arguments: VALID.create_file_link };

  /**
   * A middleware before mountMcp. It records the header sets when a request arrives and when its response finishes.
   * It reads headersDistinct first, because Node then keeps a copy.
   */
  const recordRequests = () => {
    const arrived: string[] = [];
    const finished: string[] = [];
    const before: Setup['before'] = (req, res, next) => {
      const snapshot = () => JSON.stringify([req.headersDistinct, req.headers, req.rawHeaders, req.apso]);
      arrived.push(snapshot());
      res.on('finish', () => finished.push(snapshot()));
      next();
    };
    return { arrived, finished, before };
  };

  test('[211.1] creates a file link for the tenant of the user token', async () => {
    stub.seed('acme', 'invoice.pdf');
    const result = await call(await connectOperator(), 'create_file_link');
    expect(stub.requests).toHaveLength(2);
    const [list, link] = stub.requests;
    expect(list.headers.authorization).toBe('ApsoApplication app-acme');
    expect(link.method).toBe('POST');
    expect(link.url).toBe(`${scopePath('acme')}/objects/object-1/links`);
    expect(link.headers.authorization).toBe('Bearer operator-session');
    expect(linkBodies()).toEqual([{ version: CURRENT, expiresIn: 3600 }]);
    for (const { url, headers, body } of stub.requests) {
      expect(headers).not.toHaveProperty('x-apso-operator-token');
      expect(JSON.stringify([url, headers, body.toString()])).not.toContain('Bearer good');
    }
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ url: LINK_URL, expiresIn: 3600 });
  });

  test('[211.2] lists create_file_link when the request has the operator header', async () => {
    expect(await toolNames(await connectOperator())).toEqual(LINK_TOOLS);
    expect(stub.requests).toHaveLength(0);
  });

  test('[211.3] omits create_file_link from the tool list without the operator header', async () => {
    const url = await boot();
    expect(await toolNames(await connect(url, withSession()))).toContain('create_file_link');
    expect(await toolNames(await connect(url))).toEqual(STORAGE_TOOLS);
  });

  test('[211.4] refuses a create_file_link call without the operator header', async () => {
    stub.seed('acme', 'invoice.pdf');
    expectError(await call(await connect(await boot()), 'create_file_link'), NO_SESSION);
    expect(stub.requests).toHaveLength(0);
    expect(applicationToken).not.toHaveBeenCalled();
  });

  const operatorHeaders: Array<[string, string | string[], boolean]> = [
    ['8192 letters', 'a'.repeat(8192), true],
    ['8193 letters', 'a'.repeat(8193), false],
    ['an empty value', '', false],
    ['"Bearer operator-session"', 'Bearer operator-session', false],
    ['"session-a,session-b"', 'session-a,session-b', false],
    ['two headers', ['session-a', 'session-b'], false],
  ];
  test.each(operatorHeaders)('[211.5] uses an operator header only when it has one safe value: %s', async (_, value, accepted) => {
    stub.seed('acme', 'invoice.pdf');
    const url = await boot();
    const headers = { authorization: 'Bearer good', 'x-apso-operator-token': value };
    expect(listed(await post(url, headers, 'tools/list'))).toEqual(accepted ? LINK_TOOLS : STORAGE_TOOLS);
    const { result } = (await post(url, headers, 'tools/call', LINK_CALL)).body;
    expect(result.isError).toBe(!accepted);
    if (!accepted) expect(JSON.parse(result.content[0].text)).toEqual(NO_SESSION);
    expect(stub.requests).toHaveLength(accepted ? 2 : 0);
    expect(applicationToken).toHaveBeenCalledTimes(accepted ? 1 : 0);
  });

  test('[211.6] refuses a link for a file of a different tenant', async () => {
    stub.seed('globex', 'secret.pdf');
    const result = await call(await connectOperator(), 'create_file_link', { name: 'secret.pdf', tenant: 'globex' });
    expectError(result, { status: 404, message: 'File not found' });
    expect(stub.requests.length).toBeGreaterThan(0);
    for (const request of stub.requests) expect(request.url).toContain('/tenants/acme/');
    expect(links()).toHaveLength(0);
  });

  test.each(['/mcp', '/mcp/internal'])('[211.7] keeps the operator session out of route handler requests and log lines on %s', async (address) => {
    stub.seed('acme', 'invoice.pdf');
    routeHeaders.length = 0;
    const verified: string[] = [];
    const auth: McpAuth = {
      ...good,
      verify: async (req) => {
        verified.push(JSON.stringify([req.headers, req.headersDistinct, req.rawHeaders]));
        return good.verify(req);
      },
    };
    const { arrived, finished, before } = recordRequests();
    const url = (await boot({ auth, internal: auth, controllers: [HeadersController], before })).replace('/mcp', address);
    const client = await connect(url, withSession());
    const results: string[] = [];
    const written = await recordWrites(async () => {
      results.push((await call(client, 'list_notes')).text, (await call(client, 'create_file_link')).text);
    });
    expect(routeHeaders).toHaveLength(1);
    // The client did send the session, so the checks below can fail.
    expect(arrived.join()).toContain(SESSION);
    expect(verified.length).toBeGreaterThan(0);
    expect(finished.length).toBeGreaterThan(0);
    expect(links()).toHaveLength(address === '/mcp' ? 1 : 0);
    for (const text of [JSON.stringify(routeHeaders), ...verified, ...finished, ...results, written]) expect(text).not.toContain(SESSION);
  });

  test('[211.8] serves no create_file_link on the internal address', async () => {
    stub.seed('acme', 'invoice.pdf');
    const internal = authFor({ 'Bearer operator': { tenant: 'acme', grants: GRANTS } });
    const client = await connect(`${await boot({ internal })}/internal`, withSession(SESSION, 'Bearer operator'));
    expect(await toolNames(client)).toEqual(STORAGE_TOOLS);
    expect(await call(client, 'create_file_link')).toMatchObject({ isError: true, text: 'Unknown tool create_file_link' });
    expect(stub.requests).toHaveLength(0);
  });

  test('[211.9] allows X-Apso-Operator-Token in the CORS allowed headers', async () => {
    const origin = 'https://agent.example.com';
    const response = await fetch(await boot({ allowedOrigins: [origin] }), { method: 'OPTIONS', headers: { origin } });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-headers')!.split(', ')).toContain('X-Apso-Operator-Token');
  });

  test('[211.10] stops startup when a marked route has the name of the link tool on the external address', async () => {
    const setup = { storage: storage(), controllers: [LinkClashController] };
    expect((await create({ ...setup, auth: good })).mount).toThrow('already named "create_file_link"');
    expect((await create({ ...setup, internal: good })).mount).not.toThrow();
  });

  test('[211.11] refuses an operator session without a verified user', async () => {
    stub.seed('acme', 'invoice.pdf');
    const { status } = await post(await boot(), { 'x-apso-operator-token': SESSION }, 'tools/call', LINK_CALL);
    expect(status).toBe(401);
    expect(stub.requests).toHaveLength(0);
  });

  const TOO_LARGE = { status: 413, message: 'The file is larger than 1 MiB' };

  test('[211.12] limits an upload to 1 MiB', async () => {
    const client = await connect(await boot());
    const upload = (size: number) => call(client, 'upload_file', { name: 'max.bin', content: Buffer.alloc(size, 1).toString('base64') });
    expect((await upload(1048576)).isError).toBe(false);
    expect(stub.requests.map((request) => request.body.length)).toEqual([1048576]);
    // The base64 text of 1048577 bytes has the length limit, so only the decoded length refuses it.
    for (const size of [1048577, 1048579]) expectError(await upload(size), TOO_LARGE);
    expect(stub.requests).toHaveLength(1);
    expect(applicationToken).toHaveBeenCalledTimes(1);
  });

  test('[211.13] limits a download to 1 MiB', async () => {
    stub.seed('acme', 'max.bin', [CURRENT], 'object-1', Buffer.alloc(1048576, 1));
    stub.seed('acme', 'large.bin', [CURRENT], 'object-2', Buffer.alloc(1048577, 1));
    const client = await connect(await boot());
    const largest = await call(client, 'download_file', { name: 'max.bin' });
    expect(largest.isError).toBe(false);
    expect(largest.json().size).toBe(1048576);
    expectError(await call(client, 'download_file', { name: 'large.bin' }), TOO_LARGE);
  });

  const refusedRequests: Array<[string, OutgoingHttpHeaders, number]> = [
    ['no Authorization header', { 'x-apso-operator-token': SESSION }, 401],
    ['an Origin that is not allowed', { ...withSession(), origin: 'https://evil.example.com' }, 403],
    ['a second operator header', { ...withSession(), 'x-apso-operator-token': [SESSION, 'session-b'] }, 200],
  ];
  test.each(refusedRequests)('[211.14] removes the operator header from a request with %s', async (_, headers, status) => {
    const { arrived, finished, before } = recordRequests();
    const response = await post(await boot({ before }), headers, 'tools/list');
    expect(response.status).toBe(status);
    if (status === 200) expect(listed(response)).toEqual(STORAGE_TOOLS);
    expect(arrived.join()).toContain(SESSION);
    expect(finished).toHaveLength(1);
    expect(finished[0]).not.toContain(SESSION);
    expect(finished[0]).not.toContain('session-b');
  });

  test('[211.14] removes the operator header in an app with no storage', async () => {
    routeHeaders.length = 0;
    const { arrived, finished, before } = recordRequests();
    const url = await boot({ storage: undefined, controllers: [HeadersController], before });
    const { status, body } = await post(url, withSession(), 'tools/call', { name: 'list_notes', arguments: {} });
    expect(status).toBe(200);
    expect(body.result.isError).toBe(false);
    expect(routeHeaders).toHaveLength(1);
    expect(routeHeaders[0]).not.toHaveProperty('x-apso-operator-token');
    expect(arrived.join()).toContain(SESSION);
    expect(finished.length).toBeGreaterThan(0);
    expect(finished.join()).not.toContain(SESSION);
  });

  // Scenarios of issue 214. The access hook decides on each call of the 4 file tools.
  const USER = { sub: 'user-a', tenant: 'acme', grants: GRANTS };
  const FAILURE = { status: 500, message: 'Storage request failed' };
  const REFUSAL = { allow: false, message: 'Use your own folder' };
  const FILE_TOOLS = ['upload_file', 'download_file', 'list_files', 'delete_file'];
  const connectUser = async (changes: object = {}) =>
    connect(await boot({ auth: authFor({ 'Bearer good': USER }), storage: storage(changes) }));
  const seedAll = (tenant: string, names: string[]) =>
    names.forEach((name, index) => stub.seed(tenant, name, [CURRENT], `object-${index + 1}`));
  const names = (result: Awaited<ReturnType<typeof call>>) => result.json().objects.map((object: any) => object.name);
  const expectNoRequest = () => {
    expect(stub.requests).toHaveLength(0);
    expect(applicationToken).not.toHaveBeenCalled();
  };

  test('[214.1] calls the platform when the access hook permits the tool call', async () => {
    const client = await connectUser({ access: () => ({ allow: true }) });
    const result = await call(client, 'upload_file', { name: 'user-a/a.pdf', content: 'AP+A' });
    expect(stub.requests.map(({ method, url }) => [method, url])).toEqual([['POST', `${scopePath('acme')}/objects?name=user-a%2Fa.pdf`]]);
    expect(result.isError).toBe(false);
    expect(result.json().name).toBe('user-a/a.pdf');
  });

  test.each(FILE_TOOLS)('[214.2] returns the hook message and sends no request when the access hook refuses %s', async (tool) => {
    stub.seed('acme', 'invoice.pdf');
    const client = await connectUser({ access: () => REFUSAL });
    expectError(await call(client, tool), { status: 403, message: 'Use your own folder' });
    expectNoRequest();
  });

  test.each([
    ['upload_file', { operation: 'upload', name: 'user-a/a.pdf' }],
    ['download_file', { operation: 'download', name: 'user-a/a.pdf' }],
    ['delete_file', { operation: 'remove', name: 'user-a/a.pdf' }],
    ['list_files', { operation: 'list' }],
  ])('[214.3] gives the access hook the claims, the operation and the file name of %s', async (tool, expected) => {
    stub.seed('acme', 'user-a/a.pdf');
    const access = jest.fn().mockResolvedValue({ allow: true });
    // list_files gets the unknown argument name also. It must not reach the hook.
    const result = await call(await connectUser({ access }), tool, { ...VALID[tool], name: 'user-a/a.pdf' });
    expect(result.isError).toBe(false);
    expect(access).toHaveBeenCalledTimes(1);
    const [request] = access.mock.calls[0];
    expect(request.claims).toBe(USER);
    expect(Object.keys(request).sort()).toEqual(['claims', ...Object.keys(expected)].sort());
    expect(request).toMatchObject(expected);
  });

  test.each(['user-a', 'user-a/'])('[214.4] limits list_files to the folder that the access hook returns as %s', async (prefix) => {
    seedAll('acme', ['user-a/a.pdf', 'user-a/2026/b.pdf', 'user-ab/c.pdf', 'user-b/user-a/d.pdf']);
    const result = await call(await connectUser({ access: () => ({ allow: true, prefix }) }), 'list_files');
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects?filter=user-a%2F`]);
    expect(result.isError).toBe(false);
    expect(names(result)).toEqual(['user-a/a.pdf', 'user-a/2026/b.pdf']);
    expect(result.json().count).toBe(2);
  });

  test.each(['user-b/', 'user-ab', 'user-b/user-a/'])('[214.5] refuses the list_files prefix %s outside the folder of the access hook', async (prefix) => {
    const client = await connectUser({ access: () => ({ allow: true, prefix: 'user-a/' }) });
    expectError(await call(client, 'list_files', { prefix }), { status: 403, message: 'prefix must be in the folder user-a/' });
    expectNoRequest();
  });

  test('[214.6] keeps the current behavior when McpStorage has no access hook', async () => {
    seedAll('acme', ['user-a/a.pdf', 'user-b/b.pdf']);
    // A count and a field that the package does not make show that the body has no change.
    const object = (name: string) => ({ id: name, name, versionId: CURRENT, size: 3, mimeType: 'application/pdf' });
    const page = { objects: [object('user-a/a.pdf'), object('user-b/b.pdf')], count: 7, hasMore: false, nextCursor: null, region: 'eu' };
    stub.override = ({ url }) => (url.includes('limit=10') ? { body: page } : undefined);
    const client = await connectUser();
    const listed = await call(client, 'list_files', { limit: 10, filter: '.pdf' });
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects?limit=10&filter=.pdf`]);
    expect(listed.isError).toBe(false);
    expect(listed.text).toBe(JSON.stringify(page));
    expect((await call(client, 'download_file', { name: 'user-b/b.pdf' })).isError).toBe(false);
    for (const { url } of stub.requests) expect(url).toContain('/tenants/acme/');
  });

  const fixedTenantCallers: Array<[string, object]> = [
    ['tenant "acme" with all grants', { tenant: 'acme', grants: GRANTS }],
    ['no tenant field and all grants', { grants: GRANTS }],
  ];
  test.each(fixedTenantCallers)('[214.7] sends the storage request to the tenant of the service for a caller with %s', async (_, caller) => {
    const client = await connectUser({ tenant: 'default', caller: () => caller });
    for (const tool of FILE_TOOLS) {
      const before = stub.requests.length;
      expect((await call(client, tool)).isError).toBe(false);
      expect(stub.requests.length).toBeGreaterThan(before);
    }
    for (const { url, headers } of stub.requests) {
      expect(url).toContain('/tenants/default/');
      expect(headers.authorization).toBe('ApsoApplication app-default');
    }
  });

  test('[214.8] does not call the access hook for create_file_link', async () => {
    stub.seed('acme', 'invoice.pdf');
    const access = jest.fn().mockReturnValue(REFUSAL);
    const result = await call(await connectOperator({ storage: storage({ access }) }), 'create_file_link');
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ url: LINK_URL, expiresIn: 3600 });
    expect(access).not.toHaveBeenCalled();
  });

  const invalidDecisions: Array<[string, string, () => unknown]> = [
    ['list_files', 'throws a StorageError', () => { throw new StorageError('secret-pem', 418); }],
    ['list_files', 'returns a Promise that rejects', () => Promise.reject(new Error('secret-pem'))],
    ['list_files', 'returns undefined', () => undefined],
    ['list_files', 'returns true', () => true],
    ['list_files', 'returns allow "false"', () => ({ allow: 'false' })],
    ['list_files', 'returns null', () => null],
    ['list_files', 'returns allow false with no message', () => ({ allow: false })],
    ['list_files', 'returns allow false with message " "', () => ({ allow: false, message: ' ' })],
    ['list_files', 'returns allow false with message 7', () => ({ allow: false, message: 7 })],
    ['list_files', 'returns the key prefix with the value undefined', () => ({ allow: true, prefix: undefined })],
    ['list_files', 'returns prefix ""', () => ({ allow: true, prefix: '' })],
    ['list_files', 'returns prefix "/"', () => ({ allow: true, prefix: '/' })],
    ['list_files', 'returns prefix "user-a/../user-b"', () => ({ allow: true, prefix: 'user-a/../user-b' })],
    ['upload_file', 'returns prefix "user-a/"', () => ({ allow: true, prefix: 'user-a/' })],
  ];
  test.each(invalidDecisions)('[214.9] sends no request for %s when the access hook %s', async (tool, _, access) => {
    const result = await call(await connectUser({ access }), tool);
    expectError(result, FAILURE);
    expect(result.text).not.toContain('secret-pem');
    expectNoRequest();
  });

  test.each(['upload_file', 'download_file', 'delete_file'])(
    '[214.10] refuses a file name of %s that leaves its folder after the access hook permits it',
    async (tool) => {
      const access = jest.fn(({ name }) => (name.startsWith('user-a/') ? { allow: true } : REFUSAL));
      const result = await call(await connectUser({ access }), tool, { ...VALID[tool], name: 'user-a/../user-b/x.pdf' });
      expectError(result, { status: 400, message: 'Invalid file name' });
      expect(access).toHaveReturnedWith({ allow: true });
      expectNoRequest();
    },
  );

  test('[214.11] applies the prefix and filter arguments in the folder of the access hook', async () => {
    seedAll('acme', ['user-a/a.pdf', 'user-a/2026/b.pdf', 'user-a/2026/c.txt', 'user-b/user-a/2026/d.pdf']);
    const client = await connectUser({ access: () => ({ allow: true, prefix: 'user-a/' }) });
    const result = await call(client, 'list_files', { prefix: 'user-a/2026', filter: '.pdf' });
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects?filter=user-a%2F2026%2F`]);
    expect(names(result)).toEqual(['user-a/2026/b.pdf']);
    expect(result.json().count).toBe(1);
  });

  test('[214.12] keeps the page cursor when a page has names outside the folder', async () => {
    const foreign = { id: 'object-1', name: 'user-b/user-a/d.pdf', versionId: CURRENT, size: 3, mimeType: 'application/pdf' };
    stub.override = () => (stub.requests.length === 1 ? { body: { objects: [foreign], count: 2, hasMore: true, nextCursor: 'a+b' } } : undefined);
    const client = await connectUser({ access: () => ({ allow: true, prefix: 'user-a/' }) });
    const first = await call(client, 'list_files', { limit: 1 });
    expect(first.isError).toBe(false);
    expect(first.json()).toEqual({ objects: [], count: 0, hasMore: true, nextCursor: 'a+b' });
    await call(client, 'list_files', { limit: 1, cursor: 'a+b' });
    expect(stub.requests).toHaveLength(2);
    expect(stub.requests[1].url).toBe(`${scopePath('acme')}/objects?limit=1&cursor=a%2Bb&filter=user-a%2F`);
  });

  test('[214.13] limits list_files to the prefix argument when there is no access hook', async () => {
    seedAll('acme', ['user-a/a.pdf', 'user-ab/c.pdf']);
    expect(names(await call(await connectUser(), 'list_files', { prefix: 'user-a' }))).toEqual(['user-a/a.pdf']);
  });

  test.each([[7], [''], ['/'], ['user-a/../b'], ['user-a//b']])('[214.14] rejects the list_files prefix %j', async (prefix) => {
    const result = await call(await connectUser(), 'list_files', { prefix });
    expectError(result, { status: 400, message: expect.stringMatching(/^prefix /) });
    expectNoRequest();
  });

  const invalidSettings: Array<[string, object, string]> = [
    ['tenant ""', { tenant: '' }, 'tenant'],
    ['tenant "../x"', { tenant: '../x' }, 'tenant'],
    ['tenant null', { tenant: null }, 'tenant'],
    ['access hook null', { access: null }, 'access'],
    ['access hook "user-a/"', { access: 'user-a/' }, 'access'],
  ];
  test.each(invalidSettings)('[214.15] stops startup with %s', async (_, changes, text) => {
    const { mount } = await create({ auth: good, storage: storage(changes) });
    expect(mount).toThrow(text);
  });

  const earlyRefusals: Array<[string, object, Record<string, unknown>, number, string]> = [
    ['no tenant field', { grants: GRANTS }, {}, 403, 'No storage access for this caller'],
    ['no list grant', { tenant: 'acme', grants: GRANTS.filter((grant) => grant !== 'list') }, {}, 403, 'Missing storage grant: list'],
    ['limit 0', { tenant: 'acme', grants: GRANTS }, { limit: 0 }, 400, 'limit must be an integer from 1 to 1000'],
  ];
  test.each(earlyRefusals)('[214.16] does not call the access hook when an earlier check refuses %s', async (_, caller, args, status, message) => {
    const access = jest.fn().mockReturnValue({ allow: true });
    expectError(await call(await connectUser({ access, caller: () => caller }), 'list_files', args), { status, message });
    expect(access).not.toHaveBeenCalled();
    expectNoRequest();
  });

  test.each(fixedTenantCallers)('[214.17] creates a file link in the tenant of the service for a caller with %s', async (_, caller) => {
    stub.seed('default', 'invoice.pdf');
    const client = await connectOperator({ storage: storage({ tenant: 'default', caller: () => caller }) });
    expect((await call(client, 'create_file_link')).isError).toBe(false);
    expect(stub.requests).toHaveLength(2);
    for (const { url } of stub.requests) expect(url).toContain('/tenants/default/');
    expect(stub.requests[0].headers.authorization).toBe('ApsoApplication app-default');
    expect(links().map(({ headers }) => headers.authorization)).toEqual([`Bearer ${SESSION}`]);
  });

  // Scenarios of issue 217. The access hook can return prefixes for list_files.
  const listObject = (name: string) => ({ id: name, name, versionId: CURRENT, size: 3, mimeType: 'application/pdf' });
  const sparsePrefixes = () => {
    const list: unknown[] = ['user-a/'];
    list.length = 2;
    return list;
  };

  test('[217.1] lists files from two permitted folders and excludes a third folder', async () => {
    seedAll('acme', ['user-a/a.pdf', 'org-1/b.pdf', 'other/c.pdf']);
    const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/', 'org-1/'] }) });
    const result = await call(client, 'list_files');
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects`]);
    expect(result.isError).toBe(false);
    expect(names(result)).toEqual(['user-a/a.pdf', 'org-1/b.pdf']);
    expect(result.json().count).toBe(2);
  });

  test('[217.2] applies folder rules to each prefixes entry to exclude sibling folders', async () => {
    seedAll('acme', ['user-a/a.pdf', 'org-1/b.pdf', 'user-ab/c.pdf', 'org-10/d.pdf', 'other/user-a/e.pdf']);
    const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a', 'org-1'] }) });
    const result = await call(client, 'list_files');
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects`]);
    expect(result.isError).toBe(false);
    expect(names(result)).toEqual(['user-a/a.pdf', 'org-1/b.pdf']);
    expect(result.json().count).toBe(2);
  });

  test('[217.3] lists one caller prefix inside one of the permitted folders', async () => {
    seedAll('acme', ['user-a/a.pdf', 'org-1/2026/b.pdf', 'org-1/2026/c.txt', 'other/org-1/2026/d.pdf']);
    const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/', 'org-1/'] }) });
    const result = await call(client, 'list_files', { prefix: 'org-1/2026', filter: '.pdf' });
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects?filter=org-1%2F2026%2F`]);
    expect(names(result)).toEqual(['org-1/2026/b.pdf']);
    expect(result.json().count).toBe(1);
  });

  test.each(['user-b/', 'user-ab', 'org-10/', 'other/user-a/'])(
    '[217.4] refuses the caller prefix %s outside all permitted folders',
    async (prefix) => {
      const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/', 'org-1/'] }) });
      expectError(await call(client, 'list_files', { prefix }), {
        status: 403,
        message: 'prefix must be in one of the folders user-a/, org-1/',
      });
      expectNoRequest();
    },
  );

  const bothPrefixDecisions: Array<[string, object]> = [
    ['prefix and prefixes both set', { allow: true, prefix: 'user-a/', prefixes: ['org-1/'] }],
    ['prefix undefined and prefixes set', { allow: true, prefix: undefined, prefixes: ['org-1/'] }],
    ['prefix set and prefixes undefined', { allow: true, prefix: 'user-a/', prefixes: undefined }],
  ];
  test.each(bothPrefixDecisions)('[217.5] rejects an access decision with %s', async (_, decision) => {
    const client = await connectUser({ access: () => decision });
    expectError(await call(client, 'list_files'), FAILURE);
    expectNoRequest();
  });

  test('[217.6] rejects an access decision with an empty prefixes array', async () => {
    const client = await connectUser({ access: () => ({ allow: true, prefixes: [] }) });
    expectError(await call(client, 'list_files'), FAILURE);
    expectNoRequest();
  });

  const invalidPrefixes: Array<[string, unknown]> = [
    ['"user-a/"', 'user-a/'],
    ['null', null],
    ['["user-a/",7]', ['user-a/', 7]],
    ['["user-a/",""]', ['user-a/', '']],
    ['["user-a/","/"]', ['user-a/', '/']],
    ['["user-a/","user-b/../user-c"]', ['user-a/', 'user-b/../user-c']],
    ['["user-a/","user-b//c"]', ['user-a/', 'user-b//c']],
    ['["user-a/",undefined]', ['user-a/', undefined]],
    ['a sparse array of length 2', sparsePrefixes()],
  ];
  test.each(invalidPrefixes)('[217.7] rejects an access decision with invalid prefixes %s', async (_, prefixes) => {
    const client = await connectUser({ access: () => ({ allow: true, prefixes }) });
    expectError(await call(client, 'list_files'), FAILURE);
    expectNoRequest();
  });

  test('[217.8] rejects an access decision with prefixes set to undefined', async () => {
    const client = await connectUser({ access: () => ({ allow: true, prefixes: undefined }) });
    expectError(await call(client, 'list_files'), FAILURE);
    expectNoRequest();
  });

  test.each(['upload_file', 'download_file', 'delete_file'])(
    '[217.9] rejects an access decision with prefixes for %s',
    async (tool) => {
      const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/'] }) });
      expectError(await call(client, tool), FAILURE);
      expectNoRequest();
    },
  );

  test('[217.10] sends one platform list request without caller filter and filters permitted pages locally', async () => {
    stub.override = () => ({
      body: {
        objects: [
          listObject('user-a/report.pdf'),
          listObject('org-1/report.pdf'),
          listObject('user-a/notes.txt'),
          listObject('other/report.pdf'),
        ],
        count: 4,
        hasMore: true,
        nextCursor: 'c2',
      },
    });
    const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/', 'org-1/'] }) });
    const result = await call(client, 'list_files', { limit: 10, cursor: 'a+b', filter: 'report' });
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects?limit=10&cursor=a%2Bb`]);
    expect(result.isError).toBe(false);
    expect(names(result)).toEqual(['user-a/report.pdf', 'org-1/report.pdf']);
    expect(result.json()).toMatchObject({ count: 2, hasMore: true, nextCursor: 'c2' });
  });

  test('[217.11] keeps hasMore and nextCursor with count 0 when a page has only files outside the permitted folders', async () => {
    stub.override = () =>
      stub.requests.length === 1
        ? { body: { objects: [listObject('other/c.pdf')], count: 2, hasMore: true, nextCursor: 'a+b' } }
        : undefined;
    const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/', 'org-1/'] }) });
    const first = await call(client, 'list_files', { limit: 1 });
    expect(first.isError).toBe(false);
    expect(first.json()).toEqual({ objects: [], count: 0, hasMore: true, nextCursor: 'a+b' });
    await call(client, 'list_files', { limit: 1, cursor: 'a+b' });
    expect(stub.requests).toHaveLength(2);
    expect(stub.requests[1].url).toBe(`${scopePath('acme')}/objects?limit=1&cursor=a%2Bb`);
  });

  test('[217.12] keeps single prefix behavior unchanged', async () => {
    seedAll('acme', ['user-a/a.pdf', 'user-ab/c.pdf']);
    const client = await connectUser({ access: () => ({ allow: true, prefix: 'user-a/' }) });
    const result = await call(client, 'list_files');
    expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects?filter=user-a%2F`]);
    expect(names(result)).toEqual(['user-a/a.pdf']);
    expectError(await call(client, 'list_files', { prefix: 'user-b/' }), {
      status: 403,
      message: 'prefix must be in the folder user-a/',
    });
  });

  const collapsingPrefixes: Array<[string, string[]]> = [
    ['["user-a/"]', ['user-a/']],
    ['["user-a","user-a/"]', ['user-a', 'user-a/']],
    ['["user-a/","user-a/2026/"]', ['user-a/', 'user-a/2026/']],
  ];
  test.each(collapsingPrefixes)(
    '[217.13] deduplicates and collapses prefixes %s to one single-folder filter',
    async (_, prefixes) => {
      seedAll('acme', ['user-a/a.pdf', 'user-a/2026/b.pdf', 'user-ab/c.pdf']);
      const client = await connectUser({ access: () => ({ allow: true, prefixes }) });
      const result = await call(client, 'list_files');
      expect(stub.requests.map(({ url }) => url)).toEqual([`${scopePath('acme')}/objects?filter=user-a%2F`]);
      expect(names(result)).toEqual(['user-a/a.pdf', 'user-a/2026/b.pdf']);
      expect(result.json().count).toBe(2);
    },
  );

  test.each(['org', 'org/'])(
    '[217.14] refuses the caller prefix %s that is a parent of permitted folders',
    async (prefix) => {
      const client = await connectUser({ access: () => ({ allow: true, prefixes: ['org/a/', 'org/b/'] }) });
      expectError(await call(client, 'list_files', { prefix }), {
        status: 403,
        message: 'prefix must be in one of the folders org/a/, org/b/',
      });
      expectNoRequest();
    },
  );

  test('[217.15] returns the refusal message when allow is false and prefixes is present', async () => {
    const client = await connectUser({
      access: () => ({ allow: false, message: 'Use your own folder', prefixes: ['user-a/'] }),
    });
    expectError(await call(client, 'list_files'), { status: 403, message: 'Use your own folder' });
    expectNoRequest();
  });

  test('[217.16] refuses a caller prefix outside a single-entry prefixes array with the single-folder message', async () => {
    const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/'] }) });
    expectError(await call(client, 'list_files', { prefix: 'user-b/' }), {
      status: 403,
      message: 'prefix must be in the folder user-a/',
    });
    expectNoRequest();
  });

  test('[217.17] does not let caller filter probe unpermitted folders through hasMore or nextCursor', async () => {
    const all = [listObject('other/secret-deal.pdf'), listObject('other/secret-draft.pdf')];
    stub.override = (request) => {
      const url = new URL(request.url, 'http://stub');
      const filter = url.searchParams.get('filter') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? all.length);
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const matched = all.filter(({ name }) => name.includes(filter));
      const objects = matched.slice(start, start + limit);
      const hasMore = start + limit < matched.length;
      return { body: { objects, count: objects.length, hasMore, nextCursor: hasMore ? String(start + limit) : null } };
    };
    const client = await connectUser({ access: () => ({ allow: true, prefixes: ['user-a/', 'org-1/'] }) });
    const matchProbe = await call(client, 'list_files', { limit: 1, filter: 'other/secret-' });
    const missProbe = await call(client, 'list_files', { limit: 1, filter: 'other/nonexistent-' });
    expect(stub.requests.map(({ url }) => url)).toEqual([
      `${scopePath('acme')}/objects?limit=1`,
      `${scopePath('acme')}/objects?limit=1`,
    ]);
    expect(matchProbe.isError).toBe(false);
    expect(missProbe.isError).toBe(false);
    expect(matchProbe.json()).toEqual({ objects: [], count: 0, hasMore: true, nextCursor: '1' });
    expect(missProbe.json()).toEqual(matchProbe.json());
  });
});
