import crypto from 'node:crypto';
import path from 'node:path';

function flag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

const production = process.env.NODE_ENV === 'production';
const mock = flag(process.env.MOCK);
const password = process.env.APP_PASSWORD?.trim() ?? '';

// Mock mode uses a known default password and a local fixture library. Never let
// it be enabled accidentally on a public deployment.
if (mock && production) {
  console.error(
    '[config] MOCK=1 is not allowed when NODE_ENV=production.\n' +
      '         Unset MOCK (or run with NODE_ENV=development) for local demos.',
  );
  process.exit(1);
}

if (!mock && !process.env.TERABOX_NDUS) {
  console.warn('[config] TERABOX_NDUS is not set — the library will be empty until you add it.');
}

if (!mock && !password) {
  console.error(
    '[config] APP_PASSWORD is not set. Refusing to start an unprotected media server.\n' +
      '         Set APP_PASSWORD, or use MOCK=1 for local development.',
  );
  process.exit(1);
}

const rawHost = (process.env.TERABOX_DOMAIN ?? 'terabox.com')
  .trim()
  .replace(/^https?:\/\//i, '')
  .replace(/\/.*$/, '')
  .toLowerCase();
const hostParts = rawHost.split('.').filter(Boolean);
const registrableDomain = (hostParts.length > 2 ? hostParts.slice(-2) : hostParts).join('.') || 'terabox.com';
const explicitHost = (process.env.TERABOX_HOST ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();

const uploadMaxMB = Math.min(4096, Math.max(1, Number(process.env.UPLOAD_MAX_MB ?? 4096) || 4096));

const MiB = 1024 * 1024;
const GiB = 1024 ** 3;

function boundedNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(max, Math.max(min, raw));
}

// Normalise the exposed root so `TERABOX_ROOT=Media` and `/Media/` behave the
// same as `/Media`. Reject traversal segments outright.
const rawRoot = (process.env.TERABOX_ROOT?.trim() || '/').replace(/\\/g, '/');
const libraryRoot =
  rawRoot === '/' ? '/' : `/${rawRoot.replace(/^\/+/, '').replace(/\/+$/, '')}`;
if (libraryRoot.split('/').some((part) => part === '.' || part === '..')) {
  console.error('[config] TERABOX_ROOT must not contain "." or ".." path segments.');
  process.exit(1);
}

const rawUploadDir =
  process.env.UPLOAD_DIR?.trim() || `${libraryRoot === '/' ? '' : libraryRoot}/Community`;
const uploadDir =
  path.posix
    .normalize(`/${rawUploadDir.replace(/^\/+/, '')}`)
    .replace(/\/+$/, '') || '/Community';

if (libraryRoot !== '/' && uploadDir !== libraryRoot && !uploadDir.startsWith(`${libraryRoot}/`)) {
  console.warn(
    `[config] UPLOAD_DIR (${uploadDir}) is outside TERABOX_ROOT (${libraryRoot}); uploads will not appear in the library.`,
  );
}

const DEFAULT_MEDIA_HOSTS = [
  'terabox.com',
  'teraboxapp.com',
  '1024terabox.com',
  '1024tera.com',
  'dubox.com',
  'freeterabox.com',
  'teraboxcdn.com',
];

function commaList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/^\.+/, ''))
    .filter(Boolean);
}

const mediaHosts = commaList(process.env.MEDIA_HOSTS);
if (!mediaHosts.length) mediaHosts.push(...DEFAULT_MEDIA_HOSTS);

function parseTrustProxy(value: string | undefined): number | boolean | string {
  const raw = (value ?? '').trim();
  // Do not trust X-Forwarded-For unless explicitly configured: a directly
  // exposed server would otherwise let clients spoof their rate-limit key.
  if (!raw) return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw === 'false' || raw === '0') return false;
  return raw; // e.g. "loopback" or a CIDR list
}

const sessionSecret = process.env.SESSION_SECRET?.trim() || '';
if (!sessionSecret) {
  console.warn(
    '[config] SESSION_SECRET is not set — using a random per-process secret. Sessions will be invalidated on every restart.',
  );
} else if (sessionSecret.length < 32) {
  console.warn('[config] SESSION_SECRET is shorter than 32 characters; use `openssl rand -hex 32`.');
}

if (password && password.length < 12) {
  console.warn('[config] APP_PASSWORD is shorter than 12 characters. Use a long, unique passphrase.');
}
if (production && !sessionSecret && !mock) {
  console.warn('[config] Set SESSION_SECRET in production so logins survive deploys.');
}
if (production && flag(process.env.INSECURE_COOKIES)) {
  console.warn('[config] INSECURE_COOKIES is enabled in production; session cookies are sent over plain HTTP.');
}

const rawCachePrefix = (process.env.S3_PREFIX ?? '').trim().replace(/^\/+/, '');
const cachePrefix = rawCachePrefix ? (rawCachePrefix.endsWith('/') ? rawCachePrefix : `${rawCachePrefix}/`) : 'media/';

const cacheMaxBytes = Math.max(0, Number(process.env.CACHE_MAX_GB ?? 4) || 0) * GiB;
const b2PoolMaxBytes = boundedNumber('B2_POOL_MAX_GB', 8, 0.01, 10000) * GiB;
const b2PrimaryConfigured = boundedNumber('B2_PRIMARY_MAX_GB', 4, 0.01, 10000) * GiB;
// Reserve the cache's cap inside the shared budget so the two tiers together
// can never exceed B2_POOL_MAX_GB (default 8 GB on the free 10 GB account).
const b2PrimaryMaxBytes = Math.max(0, Math.min(b2PrimaryConfigured, b2PoolMaxBytes - Math.min(cacheMaxBytes, b2PoolMaxBytes)));

export const cfg = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  mock,
  production,
  ndus: (process.env.TERABOX_NDUS ?? '').replace(/^ndus=/, '').trim(),
  // Cookie domain: regional mirrors like 1024terabox.com require this to match the
  // domain the ndus cookie was copied from.
  teraboxDomain: registrableDomain,
  // API host. Accepts a full host in TERABOX_DOMAIN (e.g. dm.1024terabox.com) or a
  // separate TERABOX_HOST. Regional mirrors may serve authenticated sessions from
  // `dm.` while `www.` still reports not-signed-in.
  teraboxHost: explicitHost || (hostParts.length > 2 ? rawHost : `www.${registrableDomain}`),
  root: libraryRoot,
  uploadMaxMB,
  uploadMaxBytes: uploadMaxMB * 1024 * 1024,
  uploadDir,
  password: password || 'dev',
  sessionSecret: sessionSecret || crypto.randomBytes(32).toString('hex'),
  insecureCookies: flag(process.env.INSECURE_COOKIES),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  mediaHosts,
  streamUA:
    process.env.TERABOX_STREAM_UA?.trim() ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  hlsQuality: process.env.HLS_QUALITY?.trim() || '720',
  // Resolve download links for the first N playable items when a folder is
  // listed, so pressing play does not wait for a TeraBox API round trip.
  prefetchDlinks: Math.min(24, Math.max(0, Number(process.env.PREFETCH_DLINKS ?? 6) || 0)),
  // S3-compatible fast cache (Backblaze B2, Cloudflare R2, MinIO, ...).
  storage: {
    endpoint: (process.env.S3_ENDPOINT ?? '').trim().replace(/\/+$/, ''),
    region: (process.env.S3_REGION ?? '').trim() || 'us-east-1',
    bucket: (process.env.S3_BUCKET ?? '').trim(),
    keyId: (process.env.S3_KEY_ID ?? '').trim(),
    appKey: (process.env.S3_APP_KEY ?? '').trim(),
    prefix: cachePrefix,
  },
  // Evict oldest cached files when the bucket exceeds this size (0 = no cap).
  // Kept modest so the playback cache and the permanent B2 files below share
  // the free 10 GB account with an ~8 GB combined safe cap.
  cacheMaxBytes,
  // Shared B2 budget: playback cache + small permanent files + hot files.
  b2PoolMaxBytes,
  // Start caching in the background the first time a file is streamed.
  autoCache: process.env.AUTO_CACHE !== '0',
  // Size-based routing for community uploads:
  //   <= smallB2MaxBytes          -> B2 permanent
  //   <= hotB2MaxBytes            -> B2 hot tier -> TeraBox after idle days
  //   >  hotB2MaxBytes            -> S3 staging -> TeraBox after idle days
  smallB2MaxBytes: boundedNumber('SMALL_B2_MAX_MB', 50, 1, 4096) * MiB,
  hotB2MaxBytes: boundedNumber('HOT_B2_MAX_MB', 1280, 1, 4096) * MiB,
  idleMoveDays: boundedNumber('IDLE_MOVE_DAYS', 7, 0.001, 365),
  // Managed files (small permanent + hot) stay within this share of the pool.
  b2PrimaryMaxBytes,
  // Dedicated S3 staging bucket (AWS S3 / any S3-compatible provider).
  // Separate from the S3_* fast-cache configuration above.
  staging: {
    endpoint: (process.env.STAGING_S3_ENDPOINT ?? '').trim().replace(/\/+$/, ''),
    region: (process.env.STAGING_S3_REGION ?? '').trim() || 'us-east-1',
    bucket: (process.env.STAGING_S3_BUCKET ?? '').trim(),
    keyId: (process.env.STAGING_S3_KEY_ID ?? '').trim(),
    appKey: (process.env.STAGING_S3_APP_KEY ?? '').trim(),
  },
  sweepIntervalMs: boundedNumber('SWEEP_INTERVAL_MIN', 15, 1, 1440) * 60_000,
} as const;
