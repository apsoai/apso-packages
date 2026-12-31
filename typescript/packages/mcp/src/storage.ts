import { ApsoAuthError, StorageClient, StorageError } from '@apso/sdk';

/**
 * DI token for the file storage of the service. Provide a McpStorage under
 * this token in any module and mountMcp serves the storage tools. A factory
 * that returns undefined means that the service has no storage.
 */
export const MCP_STORAGE = 'APSO_MCP_STORAGE';

export type McpStorageGrant = 'upload' | 'write' | 'list' | 'download' | 'remove';

/** The tenant and the storage grants of the verified caller. */
export interface McpStorageCaller {
  tenant: string;
  grants: readonly McpStorageGrant[];
}

/** The file tool operation that the access hook decides on. */
export type McpStorageOperation = 'upload' | 'download' | 'list' | 'remove';

/**
 * One file tool call, as the access hook gets it. claims is the value that
 * McpAuth.verify returned. name is the file name of the call. A list has none.
 */
export type McpStorageAccessRequest =
  | { claims: unknown; operation: 'list'; name?: undefined }
  | { claims: unknown; operation: Exclude<McpStorageOperation, 'list'>; name: string };

/**
 * The decision of the access hook. The caller sees the message of a refusal,
 * with status 403. prefix limits a list to one folder, and prefixes limits a
 * list to one or more folders. Both keys are valid for the operation list only.
 * Do not return both keys in the same decision.
 *
 * Omit both keys to permit the complete list. The key prefix or prefixes with
 * the value undefined, an empty prefixes array, or an invalid entry gives
 * status 500, so an absent claim cannot open the complete list. Return
 * { allow: false, message } when the caller has no permitted folders. Each
 * other result that is not one of these types also gives status 500.
 */
export type McpStorageAccess =
  | { allow: true; prefix?: string; prefixes?: never }
  | { allow: true; prefixes: string[]; prefix?: never }
  | { allow: false; message: string };

/** File storage of the service. The caller of a tool cannot change these values. */
export interface McpStorage {
  /** Platform API origin and base path. */
  baseURL: string;
  workspace: string;
  service: string;
  environment: string;
  /** Bucket ID. */
  bucket: string;
  /**
   * One tenant for each storage path, for example default. It replaces the
   * tenant of the caller, also for create_file_link. Without an access hook,
   * all callers with the grants share all files of this tenant.
   */
  tenant?: string;
  /**
   * Maps the value that McpAuth.verify returned to the tenant and grants.
   * Return undefined to refuse the caller. The tenant is necessary only when
   * the storage has no fixed tenant.
   */
  caller: (claims: unknown) => { tenant?: string; grants: readonly McpStorageGrant[] } | undefined;
  /** Returns the ApsoApplication JWT for this caller. */
  applicationToken: (caller: McpStorageCaller, claims: unknown) => string | Promise<string>;
  /**
   * Permits, refuses or limits one call of a file tool, after the grant and
   * argument checks. Without it, the grants decide. create_file_link does not
   * call it. If it throws, the call gets status 500 with no detail.
   */
  access?: (request: McpStorageAccessRequest) => McpStorageAccess | Promise<McpStorageAccess>;
}

// The types below stay internal to the package: index.ts does not export them.
export interface StorageToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, any>; required: string[] };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
}
// A type alias, because the MCP SDK result type has an index signature.
export type StorageToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean };

type Args = Record<string, unknown>;

interface StorageTool extends StorageToolDefinition {
  grants: McpStorageGrant[];
  /** The operation for the access hook. A tool without it does not call the hook. */
  operation?: McpStorageOperation;
  /** Checks the arguments and returns the storage call. permitted has the folders of the access hook, for list only. */
  prepare: (args: Args) => (bucket: ReturnType<StorageClient['from']>, permitted?: readonly string[]) => Promise<unknown>;
}

/** An error whose status and message the caller may read. */
class ToolError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// A path segment of the storage route. It has no dot and no slash, so a value cannot leave its scope.
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const isSegment = (value: unknown): value is string => typeof value === 'string' && SEGMENT.test(value);

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

function check(valid: boolean, message: string): asserts valid {
  if (!valid) throw new ToolError(400, message);
}
function fileName({ name }: Args): string {
  check(typeof name === 'string' && name !== '', 'name must be a string that is not empty');
  return name;
}
function optionalText(args: Args, key: string): string | undefined {
  const value = args[key];
  check(value === undefined || typeof value === 'string', `${key} must be a string`);
  return value;
}

/**
 * Makes a folder with one / at the end from a prefix, so user-a does not
 * include user-ab. Returns undefined for a value that is not a folder name.
 * The rules are those of checkName in @apso/sdk.
 */
function folderOf(prefix: unknown): string | undefined {
  if (typeof prefix !== 'string') return undefined;
  const path = prefix.replace(/\/$/, '');
  const valid =
    !/[\\%\x00-\x1f\x7f-\x9f]/.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..') &&
    // A lone surrogate does not survive the encoding of the query.
    new URLSearchParams({ path }).get('path') === path;
  return valid ? `${path}/` : undefined;
}

/**
 * Converts a non-empty array of prefixes into normalized folders for list_files.
 * Returns undefined if raw is not an array, is empty, has a hole, or has an
 * invalid entry. Removes duplicates and folders inside a broader folder.
 */
function foldersOf(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const folders: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const folder = folderOf(raw[i]);
    if (folder === undefined) return undefined;
    folders.push(folder);
  }
  const unique = [...new Set(folders)];
  return unique.filter((folder) => !unique.some((other) => other !== folder && folder.startsWith(other)));
}

/** Largest file that upload_file and download_file accept: 1 MiB. The Go and Python services have the same limit. */
const MAX_FILE_BYTES = 1048576;
/** Length of the base64 text of MAX_FILE_BYTES: 1398104. */
const MAX_BASE64_LENGTH = Math.ceil(MAX_FILE_BYTES / 3) * 4;

function checkSize(valid: boolean): void {
  if (!valid) throw new ToolError(413, 'The file is larger than 1 MiB');
}

const NAME = { type: 'string', minLength: 1, description: 'File name. It can have folders, for example reports/2026/invoice.pdf.' };

const TOOLS: StorageTool[] = [
  {
    name: 'upload_file',
    description: 'Upload a file. An upload replaces the current version of a file with the same name. The maximum file size is 1 MiB.',
    grants: ['upload', 'write'],
    operation: 'upload',
    inputSchema: {
      type: 'object',
      properties: {
        name: NAME,
        content: { type: 'string', description: 'File bytes as standard base64 with padding.' },
        contentType: { type: 'string', description: 'MIME type without parameters, for example application/pdf.' },
      },
      required: ['name', 'content'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    prepare: (args) => {
      const name = fileName(args);
      const { content } = args;
      check(typeof content === 'string', 'content must be a base64 string');
      checkSize(content.length <= MAX_BASE64_LENGTH);
      const bytes = Buffer.from(content, 'base64');
      // Buffer skips characters that are not base64, so compare the round trip.
      check(bytes.toString('base64') === content, 'content must be a base64 string');
      // Base64 text of the maximum length can hold 1 or 2 more bytes than the limit.
      checkSize(bytes.length <= MAX_FILE_BYTES);
      const contentType = optionalText(args, 'contentType');
      check(contentType === undefined || MIME_TYPE.test(contentType), 'contentType must be a MIME type without parameters');
      return async (bucket) => (await bucket.upload(name, bytes, { contentType })).object;
    },
  },
  {
    name: 'download_file',
    description: 'Download the current version of a file. The result has the file bytes as base64. The maximum file size is 1 MiB.',
    grants: ['download'],
    operation: 'download',
    inputSchema: { type: 'object', properties: { name: NAME }, required: ['name'] },
    annotations: { readOnlyHint: true, destructiveHint: false },
    prepare: (args) => {
      const name = fileName(args);
      return async (bucket) => {
        const bytes = Buffer.from(await bucket.download(name));
        checkSize(bytes.length <= MAX_FILE_BYTES);
        return { name, size: bytes.length, content: bytes.toString('base64') };
      };
    },
  },
  {
    name: 'list_files',
    description:
      'List files. When hasMore is true, call again with the same prefix and filter, and nextCursor as cursor. ' +
      'A page can have fewer files than limit, or no files, when hasMore is true.',
    grants: ['list'],
    operation: 'list',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum number of files in the result.' },
        cursor: { type: 'string', description: 'nextCursor of the previous result.' },
        filter: { type: 'string', description: 'Text to find in the file name.' },
        prefix: {
          type: 'string',
          minLength: 1,
          description: 'Folder to list, for example reports/2026. The result has the files in this folder and its subfolders only.',
        },
      },
      required: [],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    prepare: (args) => {
      const limit = args.limit as number | undefined;
      check(limit === undefined || (Number.isInteger(limit) && limit >= 1 && limit <= 1000), 'limit must be an integer from 1 to 1000');
      const cursor = optionalText(args, 'cursor');
      const filter = optionalText(args, 'filter');
      const requested = folderOf(args.prefix);
      check(args.prefix === undefined || requested !== undefined, 'prefix must be a folder name, for example reports/2026');
      return async (bucket, permitted) => {
        if (requested !== undefined && permitted !== undefined && !permitted.some((prefix) => requested.startsWith(prefix))) {
          const message =
            permitted.length === 1
              ? `prefix must be in the folder ${permitted[0]}`
              : `prefix must be in one of the folders ${permitted.join(', ')}`;
          throw new ToolError(403, message);
        }
        if (requested === undefined && permitted === undefined) return bucket.list({ limit, cursor, filter });
        if (requested !== undefined || permitted?.length === 1) {
          const folder = requested ?? permitted![0];
          // The platform finds the filter text at any position in the name, so the result needs an exact check.
          const page = await bucket.list({ limit, cursor, filter: folder });
          const objects = page.objects.filter(({ name }) => name.startsWith(folder) && name.includes(filter ?? ''));
          // The platform count includes files in other folders.
          return { objects, count: objects.length, hasMore: page.hasMore, nextCursor: page.nextCursor };
        }
        // Do not send the caller filter on an unscoped query, or filter can probe other folders via hasMore and nextCursor.
        const page = await bucket.list({ limit, cursor });
        const objects = page.objects.filter(
          ({ name }) => permitted!.some((prefix) => name.startsWith(prefix)) && name.includes(filter ?? ''),
        );
        // The platform count includes files in other folders. hasMore and nextCursor still reflect the platform page.
        return { objects, count: objects.length, hasMore: page.hasMore, nextCursor: page.nextCursor };
      };
    },
  },
  {
    name: 'delete_file',
    description:
      'Delete a file. Without version, this deletes the complete file with all its versions. ' +
      'With version, this deletes that version only. If that version is the current one, an older version becomes the current file.',
    grants: ['remove'],
    operation: 'remove',
    inputSchema: {
      type: 'object',
      properties: {
        name: NAME,
        version: { type: 'string', format: 'uuid', description: 'ID of the one version to delete. Omit it to delete the complete file.' },
      },
      required: ['name'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    prepare: (args) => {
      const name = fileName(args);
      const version = optionalText(args, 'version');
      check(version === undefined || UUID.test(version), 'version must be a UUID');
      return async (bucket) => {
        // The SDK default removes the current version only, and then an older version comes back.
        const [result] = await bucket.remove([{ name, version: version ?? 'all' }]);
        if (result.success === false) throw new ToolError(result.status, result.error);
        return result;
      };
    },
  },
];

// The platform link route has the same limit: 7 days.
const MAX_LINK_SECONDS = 604800;

/** The tool that needs the platform session of the operator. It is not in TOOLS, because only the external address serves it. */
const LINK_TOOL: StorageTool = {
  name: 'create_file_link',
  description:
    'Create a temporary link to one version of a file. Each person who has the link can read that version until the link expires. ' +
    'The platform must permit the caller to share files.',
  // A link gives the file bytes.
  grants: ['download'],
  inputSchema: {
    type: 'object',
    properties: {
      name: NAME,
      version: { type: 'string', format: 'uuid', description: 'ID of the version to share. Omit it to share the current version.' },
      expiresIn: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LINK_SECONDS,
        default: 3600,
        description: 'Lifetime of the link in seconds. The default is 3600.',
      },
    },
    required: ['name'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
  prepare: (args) => {
    const name = fileName(args);
    const version = optionalText(args, 'version');
    check(version === undefined || UUID.test(version), 'version must be a UUID');
    const expiresIn = args.expiresIn as number | undefined;
    check(
      expiresIn === undefined || (Number.isInteger(expiresIn) && expiresIn >= 1 && expiresIn <= MAX_LINK_SECONDS),
      `expiresIn must be an integer from 1 to ${MAX_LINK_SECONDS}`,
    );
    return (bucket) => bucket.createSignedUrl(name, expiresIn, { version });
  },
};

const definition = ({ name, description, inputSchema, annotations }: StorageTool): StorageToolDefinition => ({
  name,
  description,
  inputSchema,
  annotations,
});

/** The file tools as an MCP client lists them. Each address serves them. */
export const storageTools: StorageToolDefinition[] = TOOLS.map(definition);

/** The link tool as an MCP client lists it. Only the external address serves it. */
export const storageLinkTool: StorageToolDefinition = definition(LINK_TOOL);

/** Stops startup when a value of the storage configuration is not safe to build a URL from. */
export function assertStorage(storage: McpStorage): void {
  for (const field of ['workspace', 'service', 'environment', 'bucket'] as const) {
    if (!isSegment(storage[field])) {
      throw new Error(`MCP storage: ${field} must be 1-128 letters, digits, _ or -`);
    }
  }
  if (storage.tenant !== undefined && !isSegment(storage.tenant)) {
    throw new Error('MCP storage: tenant must be 1-128 letters, digits, _ or -');
  }
  if (storage.access !== undefined && typeof storage.access !== 'function') {
    throw new Error('MCP storage: access must be a function');
  }
  let protocol: string | undefined;
  try {
    protocol = new URL(storage.baseURL).protocol;
  } catch {
    // Reported below.
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error('MCP storage: baseURL must be an http: or https: URL');
  }
}

const result = (body: unknown, isError: boolean): StorageToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(body) }],
  isError,
});

function errorBody(error: unknown): { status: number; code?: string; message: string } {
  if (error instanceof StorageError) {
    return { status: error.status, ...(error.code === undefined ? {} : { code: error.code }), message: error.message };
  }
  if (error instanceof ApsoAuthError || error instanceof ToolError) return { status: error.status, message: error.message };
  // The original message can contain a secret, so the caller does not see it.
  return { status: 500, message: 'Storage request failed' };
}

/**
 * Ask the access hook for its decision on one call. Returns the folders that
 * limit a list. Each result that is not a valid decision refuses the call.
 */
async function checkAccess(storage: McpStorage, request: McpStorageAccessRequest): Promise<readonly string[] | undefined> {
  if (storage.access === undefined) return undefined;
  let decision: unknown;
  try {
    decision = await storage.access(request);
  } catch {
    // Handled below. An error of the hook never reaches the caller, whatever its class.
  }
  if (typeof decision === 'object' && decision !== null) {
    const { allow, message } = decision as { allow?: unknown; message?: unknown };
    // \p{C} has the control and format characters, which are not visible.
    if (allow === false && typeof message === 'string' && /[^\s\p{C}]/u.test(message)) throw new ToolError(403, message);
    if (allow === true) {
      // Check key presence so an absent claim with prefix or prefixes set to undefined cannot open the complete list.
      const hasPrefix = 'prefix' in decision;
      const hasPrefixes = 'prefixes' in decision;
      if (!hasPrefix && !hasPrefixes) return undefined;
      if (hasPrefix !== hasPrefixes && request.operation === 'list') {
        if (hasPrefix) {
          const folder = folderOf((decision as { prefix?: unknown }).prefix);
          if (folder !== undefined) return [folder];
        } else {
          const folders = foldersOf((decision as { prefixes?: unknown }).prefixes);
          if (folders !== undefined) return folders;
        }
      }
    }
  }
  throw new Error('access returned no valid decision');
}

/**
 * Run one storage tool as the verified caller. The scope never comes from the
 * arguments. The access hook decides on each file tool call. Only the link tool uses operatorToken, the platform session of
 * the operator. Without it, the SDK refuses the link with status 401.
 */
export async function callStorageTool(
  storage: McpStorage,
  name: string,
  args: Args,
  claims: unknown,
  operatorToken?: string,
): Promise<StorageToolResult> {
  try {
    const tool = [...TOOLS, LINK_TOOL].find((candidate) => candidate.name === name)!;
    const caller = storage.caller(claims);
    const tenant = storage.tenant === undefined ? caller?.tenant : storage.tenant;
    if (!caller || !isSegment(tenant) || !Array.isArray(caller.grants)) {
      throw new ToolError(403, 'No storage access for this caller');
    }
    const missing = tool.grants.find((grant) => !caller.grants.includes(grant));
    if (missing) throw new ToolError(403, `Missing storage grant: ${missing}`);
    // The platform refuses a token whose tenant is not the tenant in the path, so both use this caller.
    const effective = storage.tenant === undefined ? (caller as McpStorageCaller) : { ...caller, tenant };
    const run = tool.prepare(args);
    const { operation } = tool;
    const permitted =
      operation && (await checkAccess(storage, operation === 'list' ? { claims, operation } : { claims, operation, name: fileName(args) }));

    const { workspace, service, environment } = storage;
    const client = new StorageClient({
      baseURL: storage.baseURL,
      storage: {
        path: `/workspaces/${workspace}/services/${service}/environments/${environment}/tenants/${tenant}/storage`,
        applicationToken: async () => {
          let token: unknown;
          try {
            token = await storage.applicationToken(effective, claims);
          } catch {
            // Handled below. An error of the callback never reaches the caller, whatever its class.
          }
          if (typeof token !== 'string' || !token) throw new Error('applicationToken returned no token');
          return token;
        },
        linkAccessToken: tool === LINK_TOOL ? operatorToken : undefined,
      },
    });
    return result(await run(client.from(storage.bucket), permitted), false);
  } catch (error) {
    return result(errorBody(error), true);
  }
}
