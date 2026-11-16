import TeraBoxApp from 'terabox-api';
import { cfg } from './config.js';
import { SingleFlight, TtlCache } from './cache.js';
import type { AccountInfo, Kind, MediaItem, Provider } from './provider.js';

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

  return {
    id: String(id),
    name,
    path: fullPath,
    isDir,
    size: Number(raw.size ?? 0) || 0,
    mtime: Number(raw.server_mtime ?? raw.mtime ?? raw.ctime ?? 0) || 0,
    kind: isDir ? 'folder' : kindFor(name),
    thumb,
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

function teraError(action: string, res: any): Error {
  const errno = res?.errno;
  const message = res?.errmsg || res?.message || 'unknown error';
  let hint = '';
  if (errno === -6) hint = ' — TERABOX_NDUS is missing or expired';
  else if (errno === 130) hint = ' — transcoding is unavailable for this account or file (direct playback may still work)';
  return new Error(`TeraBox ${action} failed (errno ${errno ?? '?'}): ${message}${hint}`);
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

export class TeraBoxProvider implements Provider {
  readonly name = 'terabox';

  private readonly app: TeraBoxApp;
  private readonly listCache = new TtlCache<string, MediaItem[]>(30_000, 200);
  private readonly dlinkCache = new TtlCache<string, string>(8 * 60_000, 800);
  private readonly dlinkInflight = new SingleFlight<string, string>();
  private readonly accountCache = new TtlCache<string, AccountInfo | null>(5 * 60_000, 2);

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

    const res = await withRetry('list', () => this.app.getRemoteDir(target));
    if (res?.errno !== 0) throw teraError('list', res);

    const items = asArray(res.list ?? res.data?.list)
      .map((entry) => normalizeEntry(entry, target, true))
      .filter((item): item is MediaItem => item !== null)
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      });

    this.listCache.set(target, items);
    return items;
  }

  async search(term: string): Promise<MediaItem[]> {
    const query = term.trim();
    if (!query) return [];

    const res = await withRetry('search', () => this.app.search(query));
    if (res?.errno !== 0) throw teraError('search', res);

    const results = asArray(res.list ?? res.data?.list)
      .map((entry) => normalizeEntry(entry, '/', false))
      .filter((item): item is MediaItem => item !== null);

    const seen = new Set<string>();
    return results.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }

  async dlink(fsid: string): Promise<string> {
    const cached = this.dlinkCache.get(fsid);
    if (cached) return cached;

    return this.dlinkInflight.run(fsid, async () => {
      const res = await withRetry('download', () => this.app.download([Number(fsid)]));
      if (res?.errno !== 0) throw teraError('download', res);
      const link = findDirectLink(res);
      if (!link) throw new Error('TeraBox did not return a download link for this file');
      this.dlinkCache.set(fsid, link);
      return link;
    });
  }

  forgetDlink(fsid: string): void {
    this.dlinkCache.delete(fsid);
  }

  async hls(path: string, quality: string): Promise<string> {
    const allowed = new Set(['240', '360', '480', '720', '1080']);
    const q = allowed.has(quality) ? quality : cfg.hlsQuality;
    const res = await withRetry('transcode', () => this.app.getStream(path, `M3U8_AUTO_${q}`));
    if (res?.errno !== undefined && res.errno !== 0) throw teraError('transcode', res);
    const playlist = extractM3u8(res);
    if (!playlist) {
      const reason = res?.errmsg ?? res?.message ?? 'no playlist returned';
      throw new Error(`TeraBox transcode unavailable: ${reason}`);
    }
    return playlist;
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
