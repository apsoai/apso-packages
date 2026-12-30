import type { ApsoClientConfig } from './apsoClient';
import { ApsoAuthError } from './ApsoAuthError';

export interface StorageConfig {
  /** Scoped route relative to baseURL, ending in /storage. */
  path: string;
  buckets?: Record<string, string>;
  /** A pre-issued application token. Defaults to the active accessToken. */
  applicationToken?: ApsoClientConfig['accessToken'];
  /** Platform user session for issuing links only. */
  linkAccessToken?: ApsoClientConfig['accessToken'];
}
interface Metadata {
  id: string;
  size: number | null;
  mimeType: string | null;
}
export interface StorageObject extends Metadata {
  name: string;
  versionId: string;
}
export interface StorageVersion extends Metadata {
  objectId: string;
}
export interface StorageListOptions {
  limit?: number;
  cursor?: string;
  filter?: string;
}
interface Page {
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
}
export interface StorageObjectPage extends Page {
  objects: StorageObject[];
}
export interface StorageVersionPage extends Page {
  versions: StorageVersion[];
}
export interface StorageUploadOptions {
  contentType?: string;
  attemptId?: string;
  signal?: AbortSignal;
}
export interface StorageSelection {
  version?: string;
}
export interface StorageLink {
  url: string;
  expiresIn: number;
}
export type StorageRemoval = string | ({ name: string } & StorageSelection);
export type StorageRemovalResult = { index: number; operation: 'remove'; status: number } & (
  | { success: true; objectId: string; versionId: string; version?: never }
  | { success: true; objectId: string; version: 'all'; versionId?: never }
  | { success: false; error: string }
);

export class StorageError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly recoveryAction?: string,
    readonly attemptId?: string,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

function segment(value: string) {
  if (!value || value === '.' || value === '..')
    throw new StorageError('Invalid storage identifier', 400);
  return encodeURIComponent(value);
}
function checkName(name: string) {
  if (
    typeof name !== 'string' ||
    /[\\%\x00-\x1f\x7f-\x9f]/.test(name) ||
    name.split('/').some((part) => !part || part === '.' || part === '..') ||
    new URLSearchParams({ name }).get('name') !== name
  )
    throw new StorageError('Invalid file name', 400);
}
function query({ limit, cursor, filter }: StorageListOptions) {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set('limit', String(limit));
  if (cursor !== undefined) params.set('cursor', cursor);
  if (filter !== undefined) params.set('filter', filter);
  return params.toString() ? '?' + params : '';
}

export class StorageClient {
  constructor(private readonly config: ApsoClientConfig) {}
  from(bucket: string): StorageBucket {
    const { path = '/storage', buckets } = this.config.storage ?? {};
    const id =
      buckets && Object.prototype.hasOwnProperty.call(buckets, bucket) ? buckets[bucket] : bucket;
    const base = this.config.baseURL.replace(/\/+$/, '');
    return new StorageBucket(
      this.config,
      base + '/' + path.replace(/^\/+|\/+$/g, '') + '/buckets/' + segment(id),
    );
  }
}

interface RequestOptions {
  body?: BodyInit;
  upload?: { attemptId: string; size: number; type: string };
  link?: boolean;
  binary?: boolean;
  signal?: AbortSignal;
}

export class StorageBucket {
  constructor(
    private readonly config: ApsoClientConfig,
    private readonly url: string,
  ) {}

  // Storage always uses fetch so redirects and retries cannot replay writes.
  private async request<T>(
    path: string,
    { body, upload, link, binary, signal }: RequestOptions = {},
  ): Promise<T> {
    // An aborted signal sends nothing, including the token callback.
    if (signal?.aborted) throw new StorageError('Storage request aborted', 0);
    const source = link
      ? this.config.storage?.linkAccessToken
      : (this.config.storage?.applicationToken ?? this.config.accessToken);
    const token = typeof source === 'function' ? await source() : source;
    if (!token)
      throw new ApsoAuthError(
        link
          ? 'A platform user session is required to issue links'
          : 'Application session required',
        401,
      );
    const headers: Record<string, string> = {
      Authorization: (link ? 'Bearer ' : 'ApsoApplication ') + token,
    };
    if (upload) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['X-File-Content-Type'] = upload.type;
      headers['X-File-Size'] = String(upload.size);
      headers['X-Upload-Attempt-Id'] = upload.attemptId;
    } else if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, this.config.timeout || 30000);
    signal?.addEventListener('abort', abort);
    try {
      if (signal?.aborted) throw new StorageError('Storage request aborted', 0);
      const response = await fetch(this.url + path, {
        method: body === undefined ? 'GET' : 'POST',
        body,
        headers,
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit',
      });
      if (!response.ok) {
        const info = await response.json().catch(() => null);
        const message = String(info?.message ?? info?.error ?? 'Storage request failed');
        if (response.status === 401 || response.status === 403)
          throw new ApsoAuthError(
            message,
            response.status,
            response.headers.get('x-request-id') ?? undefined,
          );
        throw new StorageError(
          message,
          response.status,
          info?.code,
          info?.recoveryAction,
          upload?.attemptId,
        );
      }
      if (!binary) return await response.json();
      const bytes = await response.arrayBuffer();
      const length = response.headers.get('content-length');
      if (
        response.status !== 200 ||
        (length !== null &&
          !response.headers.has('content-encoding') &&
          Number(length) !== bytes.byteLength)
      )
        throw new StorageError('Incomplete download', 0);
      return bytes as T;
    } catch (error) {
      if (error instanceof StorageError || error instanceof ApsoAuthError) throw error;
      throw new StorageError(
        controller.signal.aborted ? 'Storage request aborted' : 'Storage transfer interrupted',
        0,
        undefined,
        undefined,
        upload?.attemptId,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  async upload(
    name: string,
    data: Blob | ArrayBuffer | Uint8Array,
    options: StorageUploadOptions = {},
  ) {
    checkName(name);
    const body = data instanceof Uint8Array ? new Uint8Array(data) : data;
    const blob = typeof Blob !== 'undefined' && data instanceof Blob ? data : undefined;
    const upload = {
      attemptId: options.attemptId ?? globalThis.crypto.randomUUID(),
      type: options.contentType || blob?.type || 'application/octet-stream',
      size: 'size' in body ? body.size : body.byteLength,
    };
    return this.request<{ object: StorageObject }>('/objects?' + new URLSearchParams({ name }), {
      body,
      upload,
      signal: options.signal,
    });
  }

  list(options: StorageListOptions & { signal?: AbortSignal } = {}) {
    return this.request<StorageObjectPage>('/objects' + query(options), {
      signal: options.signal,
    });
  }

  private async resolve(name: string, signal?: AbortSignal) {
    checkName(name);
    let cursor: string | undefined;
    do {
      const page: StorageObjectPage = await this.list({ filter: name, cursor, signal });
      const match = page.objects.find((item) => item.name === name);
      if (match) return match;
      cursor = page.hasMore ? (page.nextCursor ?? undefined) : undefined;
    } while (cursor);
    throw new StorageError('File not found', 404);
  }

  async listVersions(name: string, options: StorageListOptions = {}) {
    const file = await this.resolve(name);
    return this.request<StorageVersionPage>(
      '/objects/' + segment(file.id) + '/versions' + query(options),
    );
  }

  async download(name: string, options: StorageSelection & { signal?: AbortSignal } = {}) {
    const file = await this.resolve(name, options.signal);
    const version = segment(options.version ?? file.versionId);
    return this.request<ArrayBuffer>(
      '/objects/' + segment(file.id) + '/versions/' + version + '/download',
      { binary: true, signal: options.signal },
    );
  }

  async createSignedUrl(name: string, expiresIn = 3600, options: StorageSelection = {}) {
    // Never fall back to the application token: links need a platform user session.
    if (!this.config.storage?.linkAccessToken)
      throw new ApsoAuthError('A platform user session is required to issue links', 401);
    const file = await this.resolve(name);
    return this.request<StorageLink>('/objects/' + segment(file.id) + '/links', {
      link: true,
      body: JSON.stringify({ version: options.version ?? file.versionId, expiresIn }),
    });
  }

  async remove(files: StorageRemoval[]): Promise<StorageRemovalResult[]> {
    const results: StorageRemovalResult[] = [];
    for (let start = 0; start < files.length; start += 16) {
      const entries = [];
      const positions: number[] = [];
      for (let index = start; index < Math.min(files.length, start + 16); index++) {
        const input = files[index];
        const { name, version } = typeof input === 'string' ? { name: input } : input;
        try {
          const file = await this.resolve(name);
          entries.push({
            operation: 'remove',
            objectId: file.id,
            version: version ?? file.versionId,
          });
          positions.push(index);
        } catch (error) {
          if (!(error instanceof StorageError) || ![400, 404].includes(error.status)) throw error;
          results[index] = {
            index,
            operation: 'remove',
            success: false,
            status: error.status,
            error: error.message,
          };
        }
      }
      if (!entries.length) continue;
      const batch = await this.request<{ results: StorageRemovalResult[] }>('/batch', {
        body: JSON.stringify({ entries }),
      });
      for (const result of batch.results) {
        const index = positions[result.index];
        results[index] = { ...result, index };
      }
    }
    return results;
  }
}
