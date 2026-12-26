import crypto from 'node:crypto';
import fs from 'node:fs';
import TeraBoxApp from 'terabox-api';
import CRC32 from 'crc-32';
import { cfg } from './config.js';
import { SingleFlight, TtlCache } from './cache.js';
import { isAllowedMediaUrl } from './security.js';
import type {
  AccountInfo,
  Kind,
  MediaItem,
  Provider,
  UploadResult,
  UploadSource,
} from './provider.js';

const VIDEO_EXT = new Set([
  'mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'ts', 'm2ts', 'flv', 'wmv', 'mpg', 'mpeg', '3gp', 'ogv',
]);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus', 'wma', 'alac']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'heic', 'svg']);
const DOC_EXT = new Set(['pdf', 'epub', 'mobi', 'txt', 'srt', 'vtt', 'ass', 'doc', 'docx', 'nfo']);

export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function kindFor(name: string): Kind {
  const ext = extOf(name);
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (DOC_EXT.has(ext)) return 'doc';
  return 'other';
}

export function joinPath(dir: string, name: string): string {
  const base = dir === '/' ? '' : dir.replace(/\/+$/, '');
  return `${base}/${name}`;
}

function asArray(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

function normalizeEntry(raw: any, parentDir: string, trustParentDir: boolean): MediaItem | null {
  if (!raw || typeof raw !== 'object') return null;

  const id = raw.fs_id ?? raw.fsId ?? raw.fid ?? raw.id;
  const name = String(raw.server_filename ?? raw.filename ?? raw.name ?? '').trim();
  if (id === undefined || id === null || !name) return null;

  const isDir = Boolean(raw.isdir ?? raw.is_dir ?? raw.isDir ?? raw.dir === 1);
  const reportedPath = typeof raw.path === 'string' ? raw.path : '';

  let fullPath: string;
  if (trustParentDir) {
    fullPath = joinPath(parentDir, name);
  } else if (!reportedPath || reportedPath === '/') {
    fullPath = joinPath('/', name);
  } else if (reportedPath.endsWith(`/${name}`)) {
    fullPath = reportedPath;
  } else {
    fullPath = joinPath(reportedPath, name);
  }

  const thumbs = raw.thumbs ?? raw.thumbnails ?? {};
  let thumb: string | undefined =
    thumbs.url1 ?? thumbs.url2 ?? thumbs.url3 ?? thumbs.icon ?? raw.thumb ?? undefined;
  if (typeof thumb === 'string') {
    if (thumb.startsWith('//')) thumb = `https:${thumb}`;
    if (!/^https?:\/\//i.test(thumb)) thumb = undefined;
  } else {
    thumb = undefined;
  }

  const rawMd5 = typeof raw.md5 === 'string' ? raw.md5.trim().toLowerCase() : '';
  const md5 = /^[a-f0-9]{32}$/.test(rawMd5) ? rawMd5 : undefined;

  return {
    id: String(id),
    name,
    path: fullPath,
    isDir,
    size: Number(raw.size ?? 0) || 0,
    mtime: Number(raw.server_mtime ?? raw.mtime ?? raw.ctime ?? 0) || 0,
    kind: isDir ? 'folder' : kindFor(name),
    thumb,
    md5: isDir ? undefined : md5,
  };
}

function findDirectLink(payload: any): string | undefined {
  const candidates = [payload?.dlink, payload?.data?.dlink, payload?.data, payload];
  const seen = new Set<any>();

  const walk = (node: any, depth: number): string | undefined => {
    if (node == null || depth > 6 || seen.has(node)) return undefined;
    if (typeof node === 'string') {
      return /^https?:\/\//i.test(node) && /\/file\/|d\.terabox|dubox|1024tera/i.test(node)
        ? node
        : undefined;
    }
    if (typeof node !== 'object') return undefined;
    seen.add(node);

    for (const key of ['link', 'download_url', 'dlink', 'url']) {
      const value = node[key];
      if (typeof value === 'string' && /^https?:\/\//i.test(value)) return value;
    }
    for (const value of Object.values(node)) {
      const found = walk(value, depth + 1);
      if (found) return found;
    }
    return undefined;
  };

  for (const candidate of candidates) {
    const found = walk(candidate, 0);
    if (found) return found;
  }
  return undefined;
}

function extractM3u8(payload: any): string | undefined {
  if (typeof payload === 'string' && payload.includes('#EXTM3U')) return payload;

  const seen = new Set<any>();
  const walk = (node: any, depth: number): string | undefined => {
    if (node == null || depth > 6) return undefined;
    if (typeof node === 'string') return node.includes('#EXTM3U') ? node : undefined;
    if (typeof node !== 'object' || seen.has(node)) return undefined;
    seen.add(node);
    for (const value of Object.values(node)) {
      const found = walk(value, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  return walk(payload, 0);
}

function normalizeDir(dir: string): string {
  if (!dir) return '/';
  const trimmed = `/${dir}`.replace(/\/+/g, '/').replace(/\/$/, '');
  return trimmed || '/';
}

/** True when a remote path is inside the configured library root. */
function inLibraryRoot(remotePath: string): boolean {
  const root = cfg.root;
  if (typeof remotePath !== 'string' || !remotePath.startsWith('/')) return false;
  if (/[\\\u0000-\u001f\u007f]/.test(remotePath)) return false;
  if (remotePath.split('/').some((part) => part === '.' || part === '..')) return false;
  return root === '/' || remotePath === root || remotePath.startsWith(`${root}/`);
}

function teraError(action: string, res: any): Error {
  const errno = res?.errno;
  const message = res?.errmsg || res?.message || 'unknown error';
  let hint = '';
  if (errno === -6) hint = ' — TERABOX_NDUS is missing or expired';
  else if (errno === 130) hint = ' — transcoding is unavailable for this account or file (direct playback may still work)';
  return new Error(`TeraBox ${action} failed (errno ${errno ?? '?'}): ${message}${hint}`);
}

const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
const HASH_SLICE_SIZE = 256 * 1024;
const UPLOAD_CONCURRENCY = 3;
const UPLOAD_RETRIES = 4;

interface FileHashes {
  file: string;
  slice: string;
  crc32: number;
  chunks: string[];
}

/** Local file as a byte-range source (legacy direct upload path). */
export function localFileSource(filePath: string, size: number): UploadSource {
  return {
    size,
    async read(start: number, length: number): Promise<Buffer> {
      if (length <= 0) return Buffer.alloc(0);
      const handle = await fs.promises.open(filePath, 'r');
      try {
        const buffer = Buffer.allocUnsafe(length);
        let total = 0;
        while (total < length) {
          const { bytesRead } = await handle.read(buffer, total, length - total, start + total);
          if (bytesRead <= 0) break;
          total += bytesRead;
        }
        return buffer.subarray(0, total);
      } finally {
        await handle.close();
      }
    },
  };
}

/** TeraBox needs MD5s for the whole file, the first 256 KB, every chunk, and a CRC-32. */
export async function hashUploadSource(source: UploadSource): Promise<FileHashes> {
  if (!Number.isSafeInteger(source.size) || source.size <= 0) {
    throw new Error('Cannot upload an empty file');
  }

  const fileHash = crypto.createHash('md5');
  const sliceHash = crypto.createHash('md5');
  const chunks: string[] = [];

  let crc = 0;
  let sliceBytes = 0;

  for (let offset = 0; offset < source.size; offset += UPLOAD_CHUNK_SIZE) {
    const length = Math.min(UPLOAD_CHUNK_SIZE, source.size - offset);
    const data = await source.read(offset, length);
    if (data.length !== length) {
      throw new Error('The uploaded file changed while it was being read');
    }

    fileHash.update(data);
    crc = CRC32.buf(data, crc);
    chunks.push(crypto.createHash('md5').update(data).digest('hex'));

    if (sliceBytes < HASH_SLICE_SIZE) {
      const slicePart = data.subarray(0, Math.min(data.length, HASH_SLICE_SIZE - sliceBytes));
      sliceHash.update(slicePart);
      sliceBytes += slicePart.length;
    }
  }

  if (!chunks.length) throw new Error('Cannot upload an empty file');

  return {
    file: fileHash.digest('hex'),
    slice: sliceHash.digest('hex'),
    crc32: crc >>> 0,
    chunks,
  };
}

function cleanFileName(name: string): string {
  const base = String(name || '').split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned || 'upload';
}

export function uniqueFileName(name: string, existing: Set<string>): string {
  if (!existing.has(name.toLowerCase())) return name;

  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let counter = 1; counter < 1000; counter += 1) {
    const candidate = `${stem} (${counter})${ext}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

function isTransient(error: unknown): boolean {
  const transientCodes = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
  ]);

  let current: any = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (transientCodes.has(current.code)) return true;
    if (typeof current.message === 'string' && /socket|ECONNRESET|fetch failed/i.test(current.message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/** TeraBox's edge occasionally resets connections; retry only transport errors. */
async function withRetry<T>(action: string, fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isTransient(error) || attempt === attempts - 1) throw error;
      console.warn(`[terabox] ${action} failed (${(error as any)?.cause?.code ?? 'network'}), retrying…`);
      await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }

  throw lastError;
}

/** TeraBox's edge occasionally returns errno -9 (busy) for otherwise valid calls. */
const RETRYABLE_ERRNO = new Set([-9]);

async function withApiRetry<T extends { errno?: number } | undefined>(
  action: string,
  fn: () => Promise<T>,
  attempts = 3,
): Promise<T> {
  let last: T;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const res = await withRetry(action, fn);
    last = res;
    const errno = res?.errno;
    if (errno === undefined || errno === 0 || !RETRYABLE_ERRNO.has(errno)) return res;
    if (attempt < attempts - 1) {
      console.warn(`[terabox] ${action} returned errno ${errno}, retrying…`);
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
  return last!;
}

export class TeraBoxProvider implements Provider {
  readonly name = 'terabox';

  private readonly app: TeraBoxApp;
  private readonly listCache = new TtlCache<string, MediaItem[]>(30_000, 200);
  private readonly listInflight = new SingleFlight<string, MediaItem[]>();
  private readonly dlinkCache = new TtlCache<string, string>(8 * 60_000, 800);
  private readonly dlinkInflight = new SingleFlight<string, string>();
  private readonly accountCache = new TtlCache<string, AccountInfo | null>(5 * 60_000, 2);
  // fs_ids that were seen in a root-confined listing or search. /api/stream only
  // accepts these, so a guest cannot stream arbitrary files from the account by
  // guessing an fs_id that was never exposed by this library.
  private readonly knownIds = new TtlCache<string, true>(7 * 24 * 60 * 60_000, 50_000);
  private readonly meta = new TtlCache<string, { kind: Kind; md5?: string }>(
    7 * 24 * 60 * 60_000,
    50_000,
  );
  private dirQueue: Promise<unknown> = Promise.resolve();

  constructor() {
    this.app = new TeraBoxApp(cfg.ndus || undefined);
    // Regional TeraBox domains (e.g. 1024terabox.com) must match the cookie's domain.
    // Some mirrors serve the session from `dm.<domain>` rather than `www.<domain>`.
    this.app.TERABOX_DOMAIN = cfg.teraboxDomain;
    this.app.params.whost = `https://${cfg.teraboxHost}`;
    this.app.params.uhost = `https://c-all.${cfg.teraboxDomain}`;
    // The default 10s is tight for cold connections from some regions.
    this.app.TERABOX_TIMEOUT = 30_000;
  }

  async list(dir: string): Promise<MediaItem[]> {
    const target = normalizeDir(dir);
    const cached = this.listCache.get(target);
    if (cached) return cached;

    return this.listInflight.run(target, async () => {
      const res = await withApiRetry('list', () => this.app.getRemoteDir(target));
      if (res?.errno !== 0) throw teraError('list', res);

      const items = asArray(res.list ?? res.data?.list)
        .map((entry) => normalizeEntry(entry, target, true))
        .filter((item): item is MediaItem => item !== null)
        .sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        });

      this.remember(items);
      this.listCache.set(target, items);
      return items;
    });
  }

  /** Drop cached listings after the library changes outside the app (delete, move, upload). */
  invalidate(dir?: string): void {
    if (dir === undefined) this.listCache.clear();
    else this.listCache.delete(normalizeDir(dir));
  }

  private remember(items: MediaItem[]): void {
    for (const item of items) {
      if (!item.id || !inLibraryRoot(item.path)) continue;
      this.knownIds.set(item.id, true);
      this.meta.set(item.id, { kind: item.kind, md5: item.md5 });
    }
  }

  isKnown(fsid: string): boolean {
    return this.knownIds.get(fsid) === true;
  }

  kindOf(fsid: string): Kind | undefined {
    return this.meta.get(fsid)?.kind;
  }

  contentHash(fsid: string): string | undefined {
    return this.meta.get(fsid)?.md5;
  }

  async search(term: string): Promise<MediaItem[]> {
    const query = term.trim();
    if (!query) return [];

    const res = await withApiRetry('search', () => this.app.search(query));
    if (res?.errno !== 0) throw teraError('search', res);

    const results = asArray(res.list ?? res.data?.list)
      .map((entry) => normalizeEntry(entry, '/', false))
      .filter((item): item is MediaItem => item !== null)
      // TeraBox search is account-wide; keep results inside the exposed root.
      .filter((item) => inLibraryRoot(item.path));

    const seen = new Set<string>();
    const unique = results.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });

    this.remember(unique);
    return unique;
  }

  async dlink(fsid: string): Promise<string> {
    const cached = this.dlinkCache.get(fsid);
    if (cached) return cached;

    return this.dlinkInflight.run(fsid, async () => {
      let lastError: unknown;

      // TeraBox occasionally answers errno 0 with no dlink (throttling / not ready yet).
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const res = await withApiRetry('download', () => this.app.download([Number(fsid)]));
        if (res?.errno !== 0) throw teraError('download', res);

        const link = findDirectLink(res);
        if (link) {
          this.dlinkCache.set(fsid, link);
          return link;
        }

        lastError = new Error(
          'TeraBox did not return a download link for this file. It may still be processing, or the session may have expired.',
        );
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      }

      throw lastError;
    });
  }

  forgetDlink(fsid: string): void {
    this.dlinkCache.delete(fsid);
  }

  /** Warm the link cache for a file the user is likely to play next. */
  async prefetchDlink(fsid: string): Promise<void> {
    if (this.dlinkCache.get(fsid)) return;
    try {
      await this.dlink(fsid);
    } catch {
      /* prefetching is best effort and must never surface an error */
    }
  }

  /**
   * Raw /api/streaming call. The upstream library assumes JSON, but TeraBox returns
   * a plain M3U8 playlist for qualities the account can actually stream.
   */
  private async requestStream(remotePath: string, type: string): Promise<any> {
    const res = await fetch(`${this.app.params.whost}/api/streaming`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': String(this.app.params.ua ?? cfg.streamUA),
        Cookie: String(this.app.params.cookie ?? ''),
      },
      body: new URLSearchParams({ path: remotePath, type, vip: '2' }),
      // Never follow a redirect with the account cookie attached.
      redirect: 'manual',
      signal: AbortSignal.timeout(this.app.TERABOX_TIMEOUT || 30_000),
    });

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new Error('TeraBox streaming request returned an unexpected redirect');
    }

    const text = await res.text();
    if (!res.ok) throw new Error(`TeraBox streaming request failed (HTTP ${res.status})`);
    if (text.trimStart().startsWith('#EXTM3U')) return text;

    try {
      return JSON.parse(text);
    } catch {
      throw new Error('TeraBox returned an unexpected streaming response');
    }
  }

  async hls(path: string, quality: string): Promise<string> {
    const allowed = new Set(['240', '360', '480', '720', '1080']);
    const requested = allowed.has(quality) ? quality : cfg.hlsQuality;
    // Free accounts can stream 480p; 720p/1080p answer errno 130. Try the
    // requested quality first, then fall back to what the account can serve.
    const candidates = [...new Set([requested, '480', '360', '240'])];

    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        const res = await withRetry(
          'transcode',
          () => this.requestStream(path, `M3U8_AUTO_${candidate}`),
          2,
        );
        if (res?.errno !== undefined && res.errno !== 0) {
          lastError = teraError('transcode', res);
          continue;
        }

        const playlist = extractM3u8(res);
        if (playlist) return playlist;

        lastError = new Error(`TeraBox transcode unavailable: no playlist returned for ${candidate}p`);
      } catch (error) {
        lastError = error;
      }
    }

    const reason = lastError instanceof Error ? lastError.message : 'no playable quality available';
    throw new Error(
      `TeraBox could not transcode this file (${reason}). Direct playback may still work, or download the file.`,
    );
  }

  /** Create every missing folder along a path (createDir silently renames duplicates). */
  private ensureDir(dir: string): Promise<void> {
    const target = normalizeDir(dir);
    if (target === '/') return Promise.resolve();

    // Serialise folder creation: two racing createDir calls would make TeraBox
    // rename one of them to "Folder_20260101_120000".
    const next = this.dirQueue.then(async () => {
      const parts = target.split('/').filter(Boolean);
      let current = '/';

      for (const name of parts) {
        const parent = current;
        this.listCache.delete(parent);
        const items = await this.list(parent);
        const exists = items.some((item) => item.isDir && item.name === name);
        current = parent === '/' ? `/${name}` : `${parent}/${name}`;

        if (exists) continue;

        const res = await withRetry('create folder', () => this.app.createDir(current));
        if (res?.errno !== 0) throw teraError('create folder', res);
        this.listCache.delete(parent);
      }

      this.listCache.delete(target);
    });

    this.dirQueue = next.catch(() => {});
    return next;
  }

  /** TeraBox hands out a regional upload host (c-all.<domain> may reject with 403). */
  private async refreshUploadHost(): Promise<void> {
    // The upstream getUploadHost() mutates params.uhost before returning, so
    // remember the last good host and restore it unless the new one passes the
    // allowlist check. Otherwise a bad response would leave a cookie-stealing
    // upload origin in place despite the warning below.
    const previous = this.app.params.uhost;
    try {
      const res = await withRetry('upload host', () => this.app.getUploadHost(), 2);
      const host = typeof res?.host === 'string' ? res.host.trim().toLowerCase() : '';
      // The upload host is used for authenticated chunk uploads; only accept a
      // TeraBox-hosted origin, never an arbitrary address from the response.
      let origin = '';
      if (host) {
        try {
          const candidate = new URL(`https://${host}`).origin;
          if (isAllowedMediaUrl(`${candidate}/`)) {
            origin = candidate;
          } else {
            console.warn('[terabox] ignoring upload host outside the TeraBox allowlist');
          }
        } catch {
          console.warn('[terabox] ignoring malformed upload host');
        }
      }
      this.app.params.uhost = origin || previous;
    } catch (error) {
      this.app.params.uhost = previous;
      console.warn('[terabox] could not refresh upload host:', (error as Error)?.message ?? error);
    }
  }

  async upload(filePath: string, fileName: string, remoteDir: string): Promise<UploadResult> {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size <= 0) throw new Error('Cannot upload an empty file');
    return this.uploadFromSource(localFileSource(filePath, stat.size), fileName, remoteDir);
  }

  async uploadFromSource(
    source: UploadSource,
    fileName: string,
    remoteDir: string,
  ): Promise<UploadResult> {
    const size = source.size;
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Cannot upload an empty file');

    const dir = normalizeDir(remoteDir);
    await this.ensureDir(dir);

    const existing = new Set((await this.list(dir)).map((item) => item.name.toLowerCase()));
    const file = uniqueFileName(cleanFileName(fileName), existing);
    const hash = await hashUploadSource(source);

    const data: any = {
      remote_dir: dir,
      file,
      size,
      hash,
      upload_id: '',
    };

    const pre = await withRetry('precreate', () => this.app.precreateFile(data));
    if (pre?.errno !== 0) throw teraError('precreate', pre);

    const returnType = Number(pre.return_type ?? pre.returnType ?? 0);
    const uploadId = String(pre.uploadid ?? pre.upload_id ?? '');
    data.upload_id = uploadId;

    // return_type 2 means the content already exists on the server ("rapid upload").
    if (returnType !== 2) {
      if (!uploadId) throw new Error('TeraBox did not return an upload id');
      await this.refreshUploadHost();

      let next = 0;
      const worker = async () => {
        while (next < hash.chunks.length) {
          const index = next;
          next += 1;

          const start = index * UPLOAD_CHUNK_SIZE;
          const length = Math.min(UPLOAD_CHUNK_SIZE, size - start);
          const buffer = await source.read(start, length);
          if (buffer.length !== length) {
            throw new Error('The uploaded file changed while it was being read');
          }

          const expected = hash.chunks[index];
          const actual = crypto.createHash('md5').update(buffer).digest('hex');
          if (actual !== expected) throw new Error('The uploaded file changed while it was being read');

          let lastError: unknown;
          let hostRefreshed = false;
          for (let attempt = 0; attempt < UPLOAD_RETRIES; attempt += 1) {
            try {
              const res = await this.app.uploadChunk(
                data,
                index,
                new Blob([buffer], { type: 'application/octet-stream' }),
              );
              if (res?.md5 && res.md5 !== expected) {
                throw new Error(`TeraBox rejected chunk ${index + 1} (checksum mismatch)`);
              }
              lastError = undefined;
              break;
            } catch (error) {
              lastError = error;
              if (attempt === UPLOAD_RETRIES - 1) break;

              const forbidden = /Status: 403/.test(String((error as Error)?.message));
              const retriable =
                isTransient(error) || forbidden || Boolean((error as any)?.data?.error_code);
              if (!retriable) break;

              if (forbidden && !hostRefreshed) {
                hostRefreshed = true;
                await this.refreshUploadHost();
              }
              await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
            }
          }
          if (lastError) throw lastError;
        }
      };

      const workers = Array.from(
        { length: Math.min(UPLOAD_CONCURRENCY, hash.chunks.length) },
        () => worker(),
      );
      await Promise.all(workers);
    }

    const created = await withRetry('create file', () => this.app.createFile(data));
    if (created?.errno !== 0) throw teraError('create file', created);

    const path = created?.path ?? joinPath(dir, file);
    const rawId = created?.fs_id ?? created?.info?.fs_id ?? created?.data?.fs_id;
    const id = rawId === undefined || rawId === null ? undefined : String(rawId);

    if (id && inLibraryRoot(path)) this.knownIds.set(id, true);
    this.listCache.delete(dir);
    this.accountCache.delete('account');

    return { id, path, size };
  }

  async account(): Promise<AccountInfo | null> {
    const cached = this.accountCache.get('account');
    if (cached !== undefined) return cached;

    try {
      const login = await withRetry('check-login', () => this.app.checkLogin(), 2);
      if (login?.errno !== 0) {
        this.accountCache.set('account', null);
        return null;
      }

      const quota = await this.app.getQuota().catch(() => null);
      const used = Number(quota?.data?.used ?? quota?.used ?? 0) || undefined;
      const total = Number(quota?.data?.quota ?? quota?.data?.total ?? quota?.total ?? 0) || undefined;
      const vip = Boolean(login?.vip_type ?? login?.is_vip);

      const info: AccountInfo = { loggedIn: true, used, total, vip };
      this.accountCache.set('account', info);
      return info;
    } catch {
      this.accountCache.set('account', null);
      return null;
    }
  }
}

export { normalizeDir };
