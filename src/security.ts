import type { NextFunction, Request, Response } from 'express';
import util from 'node:util';
import { cfg } from './config.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Express route matching is case-insensitive and ignores a trailing slash, so
 * security predicates must use the same canonical form or they can be bypassed
 * with `/API/upload` or `/api/upload/`.
 */
export function canonicalPath(pathname: string): string {
  const lower = pathname.toLowerCase();
  return lower.length > 1 ? lower.replace(/\/+$/, '') || '/' : lower;
}

// Media and direct uploads use presigned URLs on the configured bucket origins.
function originOf(endpoint: string): string {
  try {
    return endpoint ? new URL(endpoint).origin : '';
  } catch {
    return '';
  }
}
const STORAGE_ORIGIN = originOf(cfg.storage.endpoint);
const STAGING_ORIGIN = originOf(cfg.staging.endpoint);
const BUCKET_ORIGINS = [...new Set([STORAGE_ORIGIN, STAGING_ORIGIN].filter(Boolean))];
const BUCKET_ORIGIN_LIST = BUCKET_ORIGINS.length ? ` ${BUCKET_ORIGINS.join(' ')}` : '';
const CONNECT_ORIGINS = BUCKET_ORIGINS.length ? ` ${BUCKET_ORIGINS.join(' ')}` : '';

/** Response headers applied to every route (pages, APIs, proxied media). */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  // The app ships no inline scripts and no third-party JS, so a strict CSP is
  // workable. blob: is needed by hls.js (MediaSource + its worker).
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self'",
      "style-src 'self'",
      // Cached/staged media is served with a 302 to the bucket origin; images
      // use the same redirect. Browser uploads PUT parts straight to the bucket.
      `img-src 'self' data: blob:${BUCKET_ORIGIN_LIST}`,
      `media-src 'self' blob:${BUCKET_ORIGIN_LIST}`,
      "font-src 'self'",
      `connect-src 'self'${CONNECT_ORIGINS}`,
      "worker-src 'self' blob:",
      "child-src 'self' blob:",
      "manifest-src 'self'",
    ].join('; '),
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  );
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  if (!cfg.insecureCookies && (req.secure || req.headers['x-forwarded-proto'] === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  // Library metadata and session state must not be cached by proxies.
  const apiPath = canonicalPath(req.path);
  if (
    (apiPath === '/api' || apiPath.startsWith('/api/')) &&
    !/^\/api\/(stream|thumb|hls\/seg)(?:\/|$)/.test(apiPath)
  ) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}

/**
 * Cheap CSRF defence for state-changing API calls. SameSite=Lax already blocks
 * cross-site form POSTs in modern browsers; this also requires a browser-style
 * Origin / Sec-Fetch-Site and rejects forged or missing values.
 */
export function csrfGuard(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) {
    next();
    return;
  }

  const site = req.get('sec-fetch-site');
  const origin = req.get('origin');
  // Browsers send at least one of these on mutating requests. Failing closed
  // prevents header-stripping clients from skipping the check entirely.
  if (!site && !origin) {
    res.status(403).json({ error: 'Missing request origin' });
    return;
  }

  if (site && site !== 'same-origin' && site !== 'none') {
    res.status(403).json({ error: 'Cross-site request rejected' });
    return;
  }

  if (origin) {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      host = '';
    }
    const expected = (req.get('host') || '').toLowerCase();
    if (!host || host.toLowerCase() !== expected) {
      res.status(403).json({ error: 'Cross-site request rejected' });
      return;
    }
  }

  next();
}

const MEDIA_SUFFIXES = cfg.mediaHosts;

/** Only TeraBox-owned hosts may be proxied, even with a valid signature. */
export function isAllowedMediaUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // Never send the TeraBox session cookie or fetch over plaintext HTTP.
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  return MEDIA_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** TeraBox fs_ids are numeric and bounded in length. */
export function isValidFsid(fsid: string): boolean {
  return /^\d{1,20}$/.test(fsid);
}

const KEY_VALUE_PATTERN = String.raw`(?:'[^']*'|"[^"]*"|\[[^\]]*\]|[^\n,}]+)`;

/** Strip session cookies and signed-URL tokens before logging an error. */
export function redact(text: string): string {
  return (
    text
      // util.inspect() quotes keys and string values: `'set-cookie': '...'`.
      // Run header redaction before token placeholders introduce `[redacted]`.
      .replace(
        new RegExp(String.raw`(['"]?(?:set-)?cookie['"]?\s*:\s*)${KEY_VALUE_PATTERN}`, 'gi'),
        '$1[redacted]',
      )
      .replace(
        new RegExp(String.raw`(['"]?authorization['"]?\s*:\s*)${KEY_VALUE_PATTERN}`, 'gi'),
        '$1[redacted]',
      )
      .replace(/(ndus=)[^;\s"'&]+/gi, '$1[redacted]')
      .replace(/(night_stream_session=)[^;\s"'&]+/gi, '$1[redacted]')
      .replace(/([?&](?:sign|token|dkey|auth|key|t)=)[^&\s"']+/gi, '$1[redacted]')
      .replace(/([?&]x-amz-(?:signature|credential|security-token)=)[^&\s"']+/gi, '$1[redacted]')
  );
}

function redactLogArg(arg: unknown): unknown {
  if (typeof arg === 'string') return redact(arg);
  if (arg === null || typeof arg !== 'object') return arg;
  if (arg instanceof Error) return redact(arg.stack || `${arg.name}: ${arg.message}`);
  return redact(util.inspect(arg, { depth: 4 }));
}

/**
 * Route every console call through redact(), including logs written directly by
 * the upstream terabox-api package.
 */
export function installLogRedaction(): void {
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  for (const method of methods) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      original(...args.map(redactLogArg));
    };
  }
}

/** In-memory per-IP limiter for cheap endpoints (metadata, not media segments). */
interface Bucket {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {
    const timer = setInterval(() => this.prune(), Math.max(windowMs, 60_000));
    timer.unref();
  }

  private prune(): void {
    const now = Date.now();
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  /** Returns the seconds to wait when limited, or 0 when the call may proceed. */
  hit(key: string): number {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && this.buckets.size >= 20_000) this.prune();
      // Bound memory even if a proxy passes through many distinct client IPs.
      if (!bucket && this.buckets.size >= 50_000) this.buckets.clear();
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return 0;
    }
    bucket.count += 1;
    if (bucket.count <= this.limit) return 0;
    return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }
}

/** Apply a limiter to all requests whose path matches. */
export function limitRequests(
  limiter: RateLimiter,
  matches: (req: Request) => boolean,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (!matches(req)) {
      next();
      return;
    }
    const wait = limiter.hit(req.ip || req.socket.remoteAddress || 'unknown');
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      res.status(429).json({ error: 'Too many requests. Slow down and try again shortly.' });
      return;
    }
    next();
  };
}
