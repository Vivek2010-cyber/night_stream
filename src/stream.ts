import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { cfg } from './config.js';
import type { Provider } from './provider.js';
import { signSegment } from './auth.js';
import { fixtureRoot } from './mock.js';
import { isAllowedMediaUrl } from './security.js';

const PASS_THROUGH_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'last-modified',
  'etag',
];

// Abort only while waiting for response headers. Once a media body is streaming
// it can legitimately take much longer than this.
const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;

function isTeraboxHost(hostname: string): boolean {
  return /(^|\.)(terabox|dubox|teraboxapp|1024terabox|1024tera)\.(com|app)$/i.test(hostname);
}

/** Content types that are safe to render inline (SVG/HTML/JS are not). */
function isInlineMediaType(contentType: string): boolean {
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (!type) return false;
  if (type.startsWith('video/') || type.startsWith('audio/')) return true;
  return /^image\/(png|jpe?g|gif|webp|bmp|avif|heic)$/.test(type);
}

function hardenProxiedResponse(res: Response, contentType: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // If a file is opened directly, make sure it cannot execute as a document.
  res.setHeader('Content-Security-Policy', 'sandbox');
  if (!isInlineMediaType(contentType)) {
    res.setHeader('Content-Type', 'application/octet-stream');
    const existing = res.getHeader('Content-Disposition');
    if (typeof existing !== 'string' || !/\battachment\b/i.test(existing)) {
      res.setHeader('Content-Disposition', 'attachment');
    }
  }
}

export function mediaHeaders(url: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': cfg.streamUA,
    referer: `https://${cfg.teraboxHost}/`,
    accept: '*/*',
    ...extra,
  };
  try {
    if (cfg.ndus && isTeraboxHost(new URL(url).hostname)) {
      headers.cookie = `lang=en; ndus=${cfg.ndus}`;
    }
  } catch {
    /* relative URL, no cookie */
  }
  return headers;
}

const MAX_MEDIA_REDIRECTS = 5;

/**
 * Fetch a media/thumbnail/HLS URL while validating every redirect hop against
 * the TeraBox host allowlist. Node's automatic redirect following would contact
 * the redirect target before we could check it (SSRF via an open redirect on an
 * allowlisted host), and could forward the ndus cookie to a foreign host.
 */
export async function fetchMedia(
  url: string,
  opts: {
    method?: string;
    headers?: Record<string, string> | ((url: string) => Record<string, string>);
    signal?: AbortSignal;
  } = {},
): Promise<globalThis.Response> {
  let current = url;
  let method = (opts.method ?? 'GET').toUpperCase();

  for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop += 1) {
    if (!isAllowedMediaUrl(current)) throw new Error('Blocked media host');
    const headers =
      typeof opts.headers === 'function'
        ? opts.headers(current)
        : (opts.headers ?? mediaHeaders(current));
    const res = await fetch(current, {
      method,
      headers,
      redirect: 'manual',
      signal: opts.signal,
    });

    if (![301, 302, 303, 307, 308].includes(res.status)) return res;

    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!location) throw new Error('Media redirect had no location');
    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch {
      throw new Error('Media redirect had an invalid location');
    }
    if (!isAllowedMediaUrl(next)) throw new Error('Media redirected to an unexpected host');
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
    }
    current = next;
  }

  throw new Error('Too many media redirects');
}

function copyHeaders(upstream: globalThis.Response, res: Response, filename?: string): void {
  for (const header of PASS_THROUGH_HEADERS) {
    const value = upstream.headers.get(header);
    if (value) res.setHeader(header, value);
  }
  if (!upstream.headers.get('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
  // Files behind an fs_id are effectively immutable, so a rewatch (or a seek
  // after a reload) can come from the browser cache instead of TeraBox.
  res.setHeader('Cache-Control', 'private, max-age=86400');

  const upstreamDisposition = upstream.headers.get('content-disposition');
  if (upstreamDisposition) {
    res.setHeader(
      'Content-Disposition',
      upstreamDisposition.replace(/[\r\n]/g, '').slice(0, 300),
    );
  } else if (filename) {
    const safe = filename.replace(/[\r\n"]/g, '').slice(0, 180);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`);
  }
}

/** A fetch aborted because the browser went away is not a server error. */
function isClientAbort(error: unknown, res: Response): boolean {
  return res.destroyed || (error instanceof Error && error.name === 'AbortError');
}

function pipeBody(body: ReadableStream<Uint8Array> | null, res: Response): void {
  if (!body) {
    res.end();
    return;
  }
  const node = Readable.fromWeb(body as any);
  node.on('error', () => res.destroy());
  res.on('close', () => node.destroy());
  node.pipe(res);
}

/**
 * Proxies a TeraBox media file, preserving Range requests so the browser can
 * seek. Direct links expire, so a 403/410 triggers one re-resolve retry.
 */
export async function streamMedia(req: Request, res: Response, provider: Provider, fsid: string): Promise<void> {
  const download = req.query.dl === '1';
  const filename = typeof req.query.name === 'string' ? req.query.name : undefined;

  if (provider.localFile) {
    const file = provider.localFile(fsid);
    if (!file) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    if (download) {
      const safe = (filename ?? path.basename(file)).replace(/[\r\n"]/g, '').slice(0, 180);
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`);
    }
    res.sendFile(file, { acceptRanges: true, cacheControl: false }, (error) => {
      if (error && !res.headersSent) res.status(404).end();
    });
    return;
  }

  const range = req.headers.range;
  const isHead = req.method === 'HEAD';

  let currentAbort: AbortController | null = null;
  const onClose = () => currentAbort?.abort();
  res.on('close', onClose);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const url = await provider.dlink(fsid);
    if (!isAllowedMediaUrl(url)) {
      res.status(502).json({ error: 'TeraBox returned an unexpected download host' });
      return;
    }

    const controller = new AbortController();
    currentAbort = controller;
    const extra: Record<string, string> = range ? { range } : {};

    let upstream: globalThis.Response;
    const headerTimer = setTimeout(() => controller.abort(), UPSTREAM_HEADER_TIMEOUT_MS);
    try {
      upstream = await fetchMedia(url, {
        method: isHead ? 'HEAD' : 'GET',
        headers: (hopUrl) => mediaHeaders(hopUrl, extra),
        signal: controller.signal,
      });
    } catch (error) {
      if (res.destroyed) return;
      if (attempt === 0) {
        provider.forgetDlink(fsid);
        continue;
      }
      throw error;
    } finally {
      clearTimeout(headerTimer);
    }

    if (!isAllowedMediaUrl(upstream.url)) {
      await upstream.body?.cancel().catch(() => {});
      res.status(502).json({ error: 'TeraBox redirected to an unexpected host' });
      return;
    }

    if ([403, 404, 410].includes(upstream.status) && attempt === 0) {
      provider.forgetDlink(fsid);
      await upstream.body?.cancel().catch(() => {});
      continue;
    }

    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {});
      res.status(502).json({ error: `TeraBox CDN returned ${upstream.status}` });
      return;
    }

    res.status(upstream.status);
    copyHeaders(upstream, res, download ? filename ?? `night_stream-${fsid}` : undefined);
    hardenProxiedResponse(res, upstream.headers.get('content-type') ?? '');

    if (isHead) {
      res.end();
      return;
    }

    res.flushHeaders();
    pipeBody(upstream.body, res);
    return;
  }

  res.status(502).json({ error: 'Could not obtain a fresh TeraBox download link' });
}

/** Streams a thumbnail from TeraBox (or a local fixture in mock mode). */
export async function streamThumb(res: Response, url: string): Promise<void> {
  if (cfg.mock && url.startsWith('/mock-file/')) {
    const file = path.join(fixtureRoot, path.basename(url));
    if (!fs.existsSync(file)) {
      res.status(404).end();
      return;
    }
    res.setHeader('Cache-Control', 'private, max-age=604800');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.sendFile(file);
    return;
  }

  if (!isAllowedMediaUrl(url)) {
    res.status(400).json({ error: 'Invalid thumbnail URL' });
    return;
  }

  const abort = new AbortController();
  res.on('close', () => abort.abort());

  let timedOut = false;
  const headerTimer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, UPSTREAM_HEADER_TIMEOUT_MS);

  let upstream: globalThis.Response;
  try {
    upstream = await fetchMedia(url, {
      headers: (hopUrl) => mediaHeaders(hopUrl),
      signal: abort.signal,
    });
  } catch (error) {
    if (isClientAbort(error, res) && !timedOut) return;
    throw error;
  } finally {
    clearTimeout(headerTimer);
  }

  if (!isAllowedMediaUrl(upstream.url)) {
    await upstream.body?.cancel().catch(() => {});
    res.status(502).json({ error: 'Thumbnail redirected to an unexpected host' });
    return;
  }

  if (!upstream.ok) {
    res.status(upstream.status === 404 ? 404 : 502).end();
    return;
  }

  const contentType = upstream.headers.get('content-type') ?? '';
  if (!/^image\//i.test(contentType)) {
    await upstream.body?.cancel().catch(() => {});
    res.status(502).json({ error: 'Thumbnail was not an image' });
    return;
  }

  res.status(200);
  res.setHeader('Content-Type', contentType);
  const length = upstream.headers.get('content-length');
  if (length) res.setHeader('Content-Length', length);
  // Signed URLs are the credential for posters; keep them in the browser cache,
  // not in shared proxy caches.
  res.setHeader('Cache-Control', 'private, max-age=604800');
  hardenProxiedResponse(res, contentType);
  pipeBody(upstream.body, res);
}

/** Streams an HLS segment or key, validating our signature to avoid an open proxy. */
export async function streamHlsAsset(req: Request, res: Response, url: string): Promise<void> {
  if (!isAllowedMediaUrl(url)) {
    res.status(400).json({ error: 'Invalid segment URL' });
    return;
  }

  const abort = new AbortController();
  res.on('close', () => abort.abort());

  let timedOut = false;
  const headerTimer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, UPSTREAM_HEADER_TIMEOUT_MS);

  let upstream: globalThis.Response;
  try {
    upstream = await fetchMedia(url, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: (hopUrl) =>
        mediaHeaders(hopUrl, req.headers.range ? { range: req.headers.range } : {}),
      signal: abort.signal,
    });
  } catch (error) {
    if (isClientAbort(error, res) && !timedOut) return;
    throw error;
  } finally {
    clearTimeout(headerTimer);
  }

  if (!isAllowedMediaUrl(upstream.url)) {
    await upstream.body?.cancel().catch(() => {});
    res.status(502).json({ error: 'Segment redirected to an unexpected host' });
    return;
  }

  if (!upstream.ok && upstream.status !== 206) {
    res.status(502).json({ error: `Media segment returned ${upstream.status}` });
    return;
  }

  res.status(upstream.status);
  for (const header of ['content-type', 'content-length', 'content-range']) {
    const value = upstream.headers.get(header);
    if (value) res.setHeader(header, value);
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  hardenProxiedResponse(res, upstream.headers.get('content-type') ?? '');

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  pipeBody(upstream.body, res);
}

export interface StreamProbe {
  status: number;
  contentType: string;
  contentRange: string | null;
  acceptRanges: string | null;
  headerMs: number;
  bytes: number;
  totalMs: number;
  mbps: number;
  host: string;
}

/**
 * Measures how fast this server can pull bytes from a CDN link: time to first
 * byte and throughput over a bounded ranged read. Used by /api/diag/stream to
 * tell a slow TeraBox link apart from a slow browser connection.
 */
export async function probeMedia(
  url: string,
  maxBytes = 4 * 1024 * 1024,
  maxMs = 8000,
): Promise<StreamProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxMs + UPSTREAM_HEADER_TIMEOUT_MS);
  const started = Date.now();

  try {
    const upstream = await fetchMedia(url, {
      headers: (hopUrl) => mediaHeaders(hopUrl, { range: `bytes=0-${maxBytes - 1}` }),
      signal: controller.signal,
    });
    const headerMs = Date.now() - started;
    const host = (() => {
      try {
        return new URL(upstream.url).hostname;
      } catch {
        return '';
      }
    })();

    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {});
      return {
        status: upstream.status,
        contentType: upstream.headers.get('content-type') ?? '',
        contentRange: null,
        acceptRanges: upstream.headers.get('accept-ranges'),
        headerMs,
        bytes: 0,
        totalMs: headerMs,
        mbps: 0,
        host,
      };
    }

    let bytes = 0;
    const body = upstream.body;
    if (body) {
      const reader = body.getReader();
      const deadline = started + maxMs;
      try {
        while (bytes < maxBytes && Date.now() < deadline) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    }

    const totalMs = Date.now() - started;
    const seconds = Math.max(0.001, (totalMs - headerMs) / 1000);
    return {
      status: upstream.status,
      contentType: upstream.headers.get('content-type') ?? '',
      contentRange: upstream.headers.get('content-range'),
      acceptRanges: upstream.headers.get('accept-ranges'),
      headerMs,
      bytes,
      totalMs,
      mbps: Number((bytes / 1024 / 1024 / seconds).toFixed(2)),
      host,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Rewrites a remote HLS playlist so every segment/key flows through /api/hls/seg. */
export function rewritePlaylist(playlist: string, baseUrl = 'https://www.terabox.com/'): string {
  const toProxy = (value: string): string => {
    let absolute: string;
    try {
      absolute = new URL(value, baseUrl).toString();
    } catch {
      return value;
    }
    if (!isAllowedMediaUrl(absolute)) return value;
    return signSegment(absolute);
  };

  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return trimmed.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${toProxy(uri)}"`);
      }
      return toProxy(trimmed);
    })
    .join('\n');
}
