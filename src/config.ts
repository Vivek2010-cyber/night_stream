import crypto from 'node:crypto';
import path from 'node:path';

function flag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

const mock = flag(process.env.MOCK);
const password = process.env.APP_PASSWORD?.trim() ?? '';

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

const uploadMaxMB = Math.min(4096, Math.max(1, Number(process.env.UPLOAD_MAX_MB ?? 512) || 512));
const libraryRoot = process.env.TERABOX_ROOT?.trim() || '/';
const rawUploadDir =
  process.env.UPLOAD_DIR?.trim() || `${libraryRoot === '/' ? '' : libraryRoot.replace(/\/+$/, '')}/Community`;
const uploadDir =
  path.posix
    .normalize(`/${rawUploadDir.replace(/^\/+/, '')}`)
    .replace(/\/+$/, '') || '/Community';

const production = process.env.NODE_ENV === 'production';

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
  if (!raw) return 1; // Render / typical single reverse proxy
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
} as const;
