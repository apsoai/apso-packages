import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { assertStorage, callStorageTool, MCP_STORAGE, McpStorage, StorageToolDefinition, storageLinkTool, storageTools } from './storage';

export { MCP_STORAGE } from './storage';
export type {
  McpStorage,
  McpStorageAccess,
  McpStorageAccessRequest,
  McpStorageCaller,
  McpStorageGrant,
  McpStorageOperation,
} from './storage';

/**
 * Minimal structural OpenAPI 3 document shape accepted by toolsFromDocument and
 * mountMcp. Structurally compatible with `@nestjs/swagger`'s `OpenAPIObject`
 * without emitting a `@nestjs/swagger` type import into `dist/index.d.ts`.
 */
export interface OpenApiDocument {
  openapi?: string;
  info?: {
    title?: string;
    description?: string;
    version?: string;
  };
  paths?: Record<string, any>;
  components?: {
    schemas?: Record<string, any>;
  };
  servers?: any[];
  security?: any[];
  tags?: any[];
  externalDocs?: any;
}

/** OpenAPI extension key that marks an operation as an MCP tool. */
export const MCP_EXTENSION = 'x-apso-mcp';

export interface McpToolOptions {
  /** Tool name the model sees. Default: the route's OpenAPI operationId. */
  name?: string;
  /** What the tool does, written for a model. Default: the route's summary. */
  description?: string;
  /** Marks the tool as destructive. Default: true for DELETE routes. */
  destructive?: boolean;
}

function loadApiExtension(): (key: string, properties: unknown) => MethodDecorator {
  try {
    // @nestjs/swagger is an optional peer dependency so npm does not auto-select
    // @nestjs/swagger@11 for NestJS 9/10 consumers that do not declare it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@nestjs/swagger').ApiExtension;
  } catch (err: any) {
    if (err?.code === 'MODULE_NOT_FOUND' && String(err?.message ?? '').includes('@nestjs/swagger')) {
      throw new Error('@McpTool requires @nestjs/swagger to be installed.');
    }
    throw err;
  }
}

/**
 * Expose a controller route as an MCP tool. The tool is the route: a call
 * runs through the app's HTTP pipeline, so guards, pipes and filters apply
 * exactly as they do for a REST caller.
 */
export const McpTool = (options: McpToolOptions = {}): MethodDecorator =>
  loadApiExtension()(MCP_EXTENSION, options) as MethodDecorator;

export interface McpRouteTool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, any>; required: string[] };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  method: string;
  /** OpenAPI path template, e.g. /invoices/{id} */
  path: string;
  query: string[];
  /**
   * Query arguments that are objects sent one key per query parameter (OpenAPI
   * `style: form, explode: true`): `{ "posts.title": "eq.x" }` goes out as
   * `?posts.title=eq.x`.
   */
  spread: string[];
}

/**
 * DI token for the app's MCP sign-in settings. Provide a McpAuth under this
 * token in any module and mountMcp picks it up, so the app's bootstrap does
 * not have to change when auth is configured.
 */
export const MCP_AUTH = 'APSO_MCP_AUTH';

/**
 * DI token for the internal address, `<path>/internal` (default
 * /mcp/internal): the one the app's own team, agents and scripts call with a
 * service credential such as an API key. Provide a McpAuth under this token
 * and mountMcp serves that address with its check. An app that provides it
 * and no MCP_AUTH serves the internal address only.
 */
export const MCP_INTERNAL_AUTH = 'APSO_MCP_INTERNAL_AUTH';

/**
 * Sign-in for MCP clients, when callers authenticate with OAuth access tokens
 * from an identity provider (Auth0, Clerk, ...). The server only describes
 * where to sign in (RFC 9728) and checks tokens; it never issues them.
 */
export interface McpAuth {
  /**
   * Issuer URLs of the identity providers whose tokens the API accepts. Empty
   * when the address has no sign-in to point a client at: a refused request
   * then gets a plain 401 and no metadata is served for the address.
   */
  authorizationServers: string[];
  /**
   * Checks the request's credentials the same way the API does. Reject (throw)
   * when they are missing, invalid or not issued for this API. When it resolves
   * to an object with a string `clientId` (the client application the token was
   * issued to), tool calls carry it at `req.apso.mcp.clientId`.
   */
  verify: (req: IncomingMessage) => Promise<unknown>;
  /**
   * Public URL of the MCP endpoint, e.g. https://api.example.com/mcp. Clients
   * ask the identity provider for a token for this URL. Default: built from
   * the request's host, which is only right when no proxy rewrites it.
   */
  resource?: string;
  /**
   * Served as `scopes_supported` in the sign-in metadata and as `scope` in the
   * 401 challenge, so a client requests these scopes at sign-in: list only the
   * scopes a client should ask for. Entries that are not valid scope tokens
   * (RFC 6750 section 3) are left out of the challenge.
   */
  scopesSupported?: string[];
  /**
   * Request headers this address does not take a credential from, for example
   * ['x-api-key'] where only a user's token is accepted. They are not passed
   * on to the route a tool calls, so a credential this address did not check
   * cannot change who the caller is there.
   */
  ignoredHeaders?: string[];
}

export interface McpOptions {
  /** Server name reported to clients. */
  name?: string;
  version?: string;
  /** Where the MCP endpoint is served. Default: /mcp */
  path?: string;
  /** OAuth sign-in for MCP clients. Default: the MCP_AUTH provider, when the app has one. */
  auth?: McpAuth;
  /** The check on the internal address, `<path>/internal`. Default: the MCP_INTERNAL_AUTH provider, when the app has one. */
  internal?: McpAuth;
  /** File storage of the service, served as tools. Default: the MCP_STORAGE provider, when the app has one. */
  storage?: McpStorage;
  /**
   * Origins a browser-based MCP client may call the endpoint from. Default: the
   * app's own setting, the comma-separated ALLOWED_ORIGINS environment
   * variable. '*' allows every origin. A request whose Origin header is not
   * allowed gets 403; requests without an Origin header (every non-browser
   * client) are not affected.
   */
  allowedOrigins?: string[] | '*';
}

/**
 * How a route, guard or interceptor tells that a request is an MCP tool call:
 * `req.apso.mcp` is set on every request dispatched for a tool. A storage tool
 * runs no route, so its call sets it on the MCP request. It is a
 * property of the in-memory request object, so no header or body a REST
 * caller sends can set it. `@apso/logging` reads the same property.
 */
export interface McpOrigin {
  /** Name of the tool that was called. */
  tool: string;
  /** Client application the caller's token was issued to, when McpAuth.verify reports it. */
  clientId?: string;
}

// What a browser client has to send and read on the MCP endpoint (Streamable
// HTTP transport and RFC 9728 challenge). Request headers are reflected from
// the preflight when it names them; this list is the fallback.
const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID, X-Api-Key, X-Request-Id, X-Apso-Operator-Token';
const CORS_EXPOSE_HEADERS = 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version, X-Request-Id';

const PRM_PATH = '/.well-known/oauth-protected-resource';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

// Headers that describe the MCP request itself, not the caller. Everything
// else (authorization, cookie, x-api-key, ...) is forwarded to the route.
const NOT_FORWARDED = new Set([
  'accept',
  'connection',
  'content-length',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
  'transfer-encoding',
]);

/** Replace every $ref with the schema it points to; MCP clients get one self-contained schema. */
const inline = (document: OpenApiDocument, node: any, seen: string[] = []): any => {
  if (Array.isArray(node)) return node.map((item) => inline(document, item, seen));
  if (!node || typeof node !== 'object') return node;
  if (typeof node.$ref === 'string') {
    const name = node.$ref.split('/').pop() as string;
    // ponytail: a self-referencing schema is cut to "any object" where it repeats.
    if (seen.includes(name)) return { type: 'object' };
    return inline(document, document.components?.schemas?.[name] ?? {}, [...seen, name]);
  }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, inline(document, value, seen)]));
};

const ignoredHeaders = (auth?: McpAuth): string[] => (auth?.ignoredHeaders ?? []).map((header) => header.toLowerCase());

/** Carries the platform session of the operator, without a scheme. */
const OPERATOR_HEADER = 'x-apso-operator-token';

/**
 * Remove the operator session from the request and return it. Undefined when
 * the header is absent or is not one safe value. The header is removed in each
 * case, so no later code can read it.
 */
function takeOperatorToken(req: IncomingMessage): string | undefined {
  // Before the change to rawHeaders: at the first read, Node builds these two sets from
  // rawHeaders with its original length, so a read after the change throws.
  const { headers, headersDistinct } = req;
  const value = headers[OPERATOR_HEADER];
  delete headers[OPERATOR_HEADER];
  // Old Node versions have no headersDistinct.
  if (headersDistinct) delete headersDistinct[OPERATOR_HEADER];
  // rawHeaders has a name and then its value. Go backwards, so a removal does not move the next pair.
  for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
    if (req.rawHeaders[i].toLowerCase() === OPERATOR_HEADER) req.rawHeaders.splice(i, 2);
  }
  // Two headers arrive as one value with a comma: Node joins them with ", " and a proxy can use ",".
  return typeof value === 'string' && /^[!-~]{1,8192}$/.test(value) && !value.includes(',') ? value : undefined;
}

/** Build the tool list from the routes marked with @McpTool in an OpenAPI document. */
export function toolsFromDocument(document: OpenApiDocument): McpRouteTool[] {
  const tools: McpRouteTool[] = [];
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const method of METHODS) {
      const operation: any = (item as any)[method];
      const options: McpToolOptions | undefined = operation?.[MCP_EXTENSION];
      if (!options) continue;

      const route = `${method.toUpperCase()} ${path}`;
      const name = options.name ?? operation.operationId;
      if (!/^[\w-]{1,64}$/.test(name ?? '')) {
        throw new Error(`@McpTool on ${route}: name "${name}" must be 1-64 letters, digits, _ or -`);
      }
      if (tools.some((tool) => tool.name === name)) {
        throw new Error(`@McpTool on ${route}: another tool is already named "${name}"`);
      }

      const properties: Record<string, any> = {};
      const required: string[] = [];
      const query: string[] = [];
      const spread: string[] = [];
      for (const parameter of [...((item as any).parameters ?? []), ...(operation.parameters ?? [])]) {
        if (parameter.in !== 'path' && parameter.in !== 'query') continue;
        const schema = inline(document, parameter.schema ?? {});
        properties[parameter.name] = {
          ...schema,
          ...(parameter.description ? { description: parameter.description } : {}),
        };
        // An object in the query is exploded by default (style: form).
        const exploded = schema.type === 'object' && parameter.explode !== false && (parameter.style ?? 'form') === 'form';
        if (parameter.in === 'query') (exploded ? spread : query).push(parameter.name);
        if (parameter.required) required.push(parameter.name);
      }

      const body = operation.requestBody?.content?.['application/json']?.schema;
      if (body) {
        const schema = inline(document, body);
        // A body typed `any` gives the model nothing to fill in.
        if (schema.type === 'object' && !schema.properties && !schema.additionalProperties) {
          throw new Error(`@McpTool on ${route}: the body has no schema. Type it with a DTO class whose fields use @ApiProperty.`);
        }
        properties.body = schema;
        required.push('body');
      }

      tools.push({
        name,
        // The operation description is where a route explains its query syntax.
        description: options.description ?? ([operation.summary, operation.description].filter(Boolean).join('. ') || route),
        inputSchema: { type: 'object', properties, required },
        annotations: {
          readOnlyHint: method === 'get',
          destructiveHint: options.destructive ?? method === 'delete',
        },
        method: method.toUpperCase(),
        path,
        query,
        spread,
      });
    }
  }
  return tools;
}

/**
 * Hand one request to the app's HTTP handler without a network hop, the way a
 * Lambda adapter does. The whole pipeline runs: middleware, guards, pipes.
 */
function dispatchInMemory(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  method: string,
  url: string,
  headers: Record<string, string>,
  origin: McpOrigin,
  body?: unknown,
): Promise<{ statusCode: number; payload: string; contentRange?: string }> {
  return new Promise((resolve) => {
    const req = new IncomingMessage(new Socket());
    (req as any).apso = { mcp: origin };
    req.method = method;
    req.url = url;
    req.headers = { ...headers };
    if (body !== undefined) {
      const data = Buffer.from(JSON.stringify(body));
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(data.length);
      req.push(data);
    }
    req.push(null);

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const collect = (chunk: unknown, encoding: unknown) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8'));
      }
    };
    res.write = ((chunk: unknown, encoding?: unknown) => {
      collect(chunk, encoding);
      return true;
    }) as any;
    res.end = ((chunk?: unknown, encoding?: unknown) => {
      collect(chunk, encoding);
      res.emit('finish');
      const contentRange = res.getHeader('content-range');
      resolve({
        statusCode: res.statusCode,
        payload: Buffer.concat(chunks).toString('utf8'),
        ...(contentRange ? { contentRange: String(contentRange) } : {}),
      });
      return res;
    }) as any;
    handler(req, res);
  });
}

/** Run one tool as an in-memory HTTP request against the app, as the MCP caller. */
async function callTool(
  dispatch: any,
  tool: McpRouteTool,
  args: Record<string, any>,
  callerHeaders: IncomingMessage['headers'],
  clientId?: string,
  ignored: string[] = [],
) {
  const missing: string[] = [];
  const path = tool.path.replace(/\{(\w+)\}/g, (_, key) => {
    if (args[key] === undefined || args[key] === null || args[key] === '') missing.push(key);
    return encodeURIComponent(String(args[key]));
  });
  if (missing.length > 0) {
    return { content: [{ type: 'text' as const, text: `Missing ${missing.join(', ')}` }], isError: true };
  }

  const search = new URLSearchParams();
  for (const key of tool.query) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) search.append(key, String(item));
  }
  for (const key of tool.spread) {
    const value = args[key];
    if (!value || typeof value !== 'object') continue;
    for (const [name, item] of Object.entries(value)) {
      if (item !== undefined && item !== null) search.append(name, String(item));
    }
  }
  const qs = search.toString();

  const headers: Record<string, string> = { accept: 'application/json' };
  for (const [key, value] of Object.entries(callerHeaders)) {
    if (value !== undefined && !NOT_FORWARDED.has(key) && !ignored.includes(key)) headers[key] = Array.isArray(value) ? value.join(', ') : value;
  }

  const response = await dispatchInMemory(dispatch, tool.method, qs ? `${path}?${qs}` : path, headers, { tool: tool.name, ...(clientId ? { clientId } : {}) }, args.body);
  const content = [{ type: 'text' as const, text: response.payload || `HTTP ${response.statusCode}` }];
  // 206: the route returned part of the matching rows. The model only sees
  // the body, so say it, or a default page size reads as the whole result.
  if (response.statusCode === 206 && response.contentRange) {
    content.push({
      type: 'text' as const,
      text: `Partial result: rows ${response.contentRange.replace('/', ' of ')}. Send limit and offset for the rest.`,
    });
  }
  return { content, isError: response.statusCode >= 400 };
}

/** The MCP endpoint's public URL: the configured one, else what the request used. */
function resourceUrl(req: IncomingMessage, auth: McpAuth, mcpPath: string): URL {
  if (auth.resource) return new URL(auth.resource);
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.split(',')[0].trim();
  const proto = first(req.headers['x-forwarded-proto']) ?? ((req.socket as any)?.encrypted ? 'https' : 'http');
  const host = first(req.headers['x-forwarded-host']) ?? req.headers.host ?? 'localhost';
  return new URL(`${proto}://${host}${mcpPath}`);
}

/** Where a client finds the sign-in metadata for this endpoint (RFC 9728 path form). */
function metadataUrl(resource: URL): string {
  return `${resource.origin}${PRM_PATH}${resource.pathname === '/' ? '' : resource.pathname}`;
}

/**
 * Serve the routes marked with @McpTool as an MCP server (Streamable HTTP,
 * stateless). Call it before the app starts, with the app's OpenAPI document.
 * Nothing is mounted when no route is marked and the app has no file storage.
 *
 * Calling a tool is always checked by the route's own guards. With OAuth
 * sign-in configured (McpAuth), every request to the endpoint needs a valid
 * token and an unauthenticated one gets the 401 that starts sign-in.
 * Without it, listing tools is open, like the OpenAPI document.
 *
 * With a check for the internal address (MCP_INTERNAL_AUTH) the same tools are
 * also served at `<path>/internal`, where that check decides who may call. An
 * app with that check and no OAuth sign-in serves the internal address only.
 *
 * With file storage (McpStorage), the endpoint also serves upload_file,
 * download_file, list_files and delete_file. They need a McpAuth, because the
 * grants come from the verified caller. The tenant comes from the caller also,
 * unless the storage has a fixed tenant. The access hook of the storage can
 * refuse or limit each call. The returned list has the route tools only.
 *
 * The external address also serves create_file_link. The platform authorizes
 * each link with the platform session of the operator, which the client sends
 * in the X-Apso-Operator-Token header. The tenant is the same as for the file
 * tools, and the access hook is not called. The tool list has the tool only
 * when the request has the header, and a call without it gets status 401. Each
 * address removes the header from the request first, so the session goes to the
 * platform link route only.
 */
export function mountMcp(app: INestApplication, document: OpenApiDocument, options: McpOptions = {}): McpRouteTool[] {
  const tools = toolsFromDocument(document);
  // Look the provider up by scanning modules: app.get() on a missing token
  // ends the process under Nest's default abortOnError. No provider means
  // callers authenticate some other way (API key, session).
  const provided = <T>(token: string): T | undefined => {
    for (const module of app.get(ModulesContainer).values()) {
      const instance = module.providers.get(token)?.instance as T | undefined;
      if (instance) return instance;
    }
    return undefined;
  };
  const storage = options.storage ?? provided<McpStorage>(MCP_STORAGE);
  if (tools.length === 0 && !storage) return tools;
  const dispatch = app.getHttpAdapter().getInstance();
  const mcpPath = options.path ?? '/mcp';
  const external = options.auth ?? provided<McpAuth>(MCP_AUTH);
  const internal = options.internal ?? provided<McpAuth>(MCP_INTERNAL_AUTH);
  if (storage) {
    if (!external && !internal) {
      throw new Error('MCP storage needs a verified caller: provide MCP_AUTH or MCP_INTERNAL_AUTH');
    }
    assertStorage(storage);
  }
  const internalPath = `${mcpPath}/internal`;
  const fileTools = storage ? storageTools : [];
  // One address per audience. The internal one is mounted first: Express
  // matches a mount path as a prefix, so mcpPath would answer for it. With a
  // check for the internal address and no sign-in, mcpPath is not served:
  // nothing is left open beside the checked address.
  const endpoints: Array<{ path: string; auth?: McpAuth; files: StorageToolDefinition[] }> = [
    ...(internal ? [{ path: internalPath, auth: internal, files: fileTools }] : []),
    ...(external || !internal ? [{ path: mcpPath, auth: external, files: storage ? [...fileTools, storageLinkTool] : fileTools }] : []),
  ];
  // Before the first app.use, so a startup error leaves no route mounted.
  for (const { name } of endpoints.flatMap((endpoint) => endpoint.files)) {
    const route = tools.find((tool) => tool.name === name);
    if (route) throw new Error(`@McpTool on ${route.method} ${route.path}: another tool is already named "${name}"`);
  }

  if (endpoints.some((endpoint) => endpoint.auth?.authorizationServers.length)) {
    // Tells an MCP client where to sign in. Public by design, and readable
    // from a browser-based client on another origin.
    app.use(PRM_PATH, (req: IncomingMessage, res: ServerResponse, next: () => void) => {
      // The internal address is described at its own path only. Every other
      // form, the root one included, describes mcpPath.
      const asked = (req.url ?? '').split('?')[0].replace(/\/+$/, '') === internalPath ? internalPath : mcpPath;
      const endpoint = endpoints.find((candidate) => candidate.path === asked);
      const settings = endpoint?.auth;
      if (!endpoint || !settings || settings.authorizationServers.length === 0) return next();
      const resource = resourceUrl(req, settings, endpoint.path);
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'max-age=300' });
      res.end(
        JSON.stringify({
          resource: resource.href.replace(/\/$/, ''),
          authorization_servers: settings.authorizationServers,
          bearer_methods_supported: ['header'],
          ...(settings.scopesSupported ? { scopes_supported: settings.scopesSupported } : {}),
        }),
      );
    });
  }

  const routeTools = tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));

  const allowedOrigins =
    options.allowedOrigins ??
    (process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);

  // The body when something upstream already read it: a Lambda adapter such as
  // @vendia/serverless-express hands it over as a Buffer on req.body, and a
  // body parser mounted before /mcp leaves an object. Undefined means the
  // transport reads the stream itself. Invalid JSON is left for the transport
  // to report.
  const bufferedBody = (req: IncomingMessage): unknown => {
    const body = (req as { body?: unknown }).body;
    if (Buffer.isBuffer(body) || typeof body === 'string') {
      try {
        return JSON.parse(body.toString());
      } catch {
        return undefined;
      }
    }
    return body && typeof body === 'object' && Object.keys(body).length > 0 ? body : undefined;
  };

  // The challenge's scope list, built once per address. Only RFC 6750 scope
  // tokens go in: anything else would break the header or make Node throw.
  const scopeList = (auth?: McpAuth) =>
    (auth?.scopesSupported ?? []).filter((scope) => /^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope)).join(' ');
  const serve = ({ path, auth, files }: (typeof endpoints)[number], scopes = scopeList(auth)) => app.use(path, async (req: IncomingMessage, res: ServerResponse) => {
    // First, so the callback, the routes and the logs cannot read the session.
    const operatorToken = takeOperatorToken(req);
    const ignored = ignoredHeaders(auth);
    const origin = req.headers.origin;
    if (origin) {
      // The MCP transport requires 403 for an Origin that is not allowed.
      if (allowedOrigins !== '*' && !allowedOrigins.includes(origin)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Origin not allowed' }, id: null }));
        return;
      }
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': req.headers['access-control-request-headers'] ?? CORS_ALLOW_HEADERS,
          'access-control-max-age': '86400',
        });
        res.end();
        return;
      }
    }
    let clientId: string | undefined;
    let claims: unknown;
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    if (auth) {
      try {
        const verified: any = await auth.verify(req);
        claims = verified;
        if (typeof verified?.clientId === 'string') clientId = verified.clientId;
      } catch {
        // The 401 is what starts sign-in: it points the client at the metadata.
        // An address with no sign-in to point at answers a plain 401.
        const challenge = `Bearer resource_metadata="${metadataUrl(resourceUrl(req, auth, path))}"${scopes ? `, scope="${scopes}"` : ''}`;
        res.writeHead(401, {
          ...(auth.authorizationServers.length > 0
            ? { 'www-authenticate': req.headers.authorization ? `${challenge}, error="invalid_token"` : challenge }
            : {}),
          'content-type': 'application/json',
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    }
    const server = new Server(
      { name: options.name ?? document.info?.title ?? 'api', version: options.version ?? document.info?.version ?? '1.0' },
      { capabilities: { tools: {} } },
    );
    const listed = operatorToken ? files : files.filter((tool) => tool !== storageLinkTool);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...routeTools, ...listed] }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (storage && files.some((candidate) => candidate.name === params.name)) {
        // No route runs, so name the tool on the MCP request itself for the audit log.
        const mcp: McpOrigin = { tool: params.name, ...(clientId ? { clientId } : {}) };
        (req as any).apso = { ...(req as any).apso, mcp };
        return callStorageTool(storage, params.name, params.arguments ?? {}, claims, operatorToken);
      }
      const tool = tools.find((candidate) => candidate.name === params.name);
      if (!tool) {
        return { content: [{ type: 'text' as const, text: `Unknown tool ${params.name}` }], isError: true };
      }
      return callTool(dispatch, tool, params.arguments ?? {}, req.headers, clientId, ignored);
    });
    // One JSON body per request instead of an event stream. Nothing here streams,
    // and a Lambda adapter or a buffering gateway never finishes a streamed reply.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, bufferedBody(req));
  });
  for (const endpoint of endpoints) serve(endpoint);
  return tools;
}
